let lastVideo = null;
let ignoreLocalUpdatesUntil = 0;
let eventTimer = null;
let scanTimer = null;

const HEARTBEAT_MS = 5000;
const IGNORE_AFTER_APPLY_MS = 1500;
const isTop = window.top === window;

// Shared with overlay.js (same isolated world, top frame only). The overlay
// uses it on devices without a side panel (iPad) to reach the page's video
// without any chrome.tabs API.
const local = (globalThis.telebeeLocal = {
  onEvent: null, // (state) => void
  onError: null, // (message) => void
  getPlayback: null,
  setPlayback: null
});

/* ---------- Finding and watching the video ---------- */

function findVideo() {
  const videos = [...document.querySelectorAll("video")].filter(video => {
    const rect = video.getBoundingClientRect();
    return rect.width > 1 && rect.height > 1;
  });
  const video = videos.find(item => item.readyState >= 2 && item.duration > 0) ||
    videos.find(item => item.readyState >= 2) ||
    videos.find(item => item.duration > 0) ||
    document.querySelector("video");
  if (video !== lastVideo) {
    lastVideo = video;
    attachPlaybackEvents(video);
  }
  return video;
}

function attachPlaybackEvents(video) {
  if (!video || video.dataset.telebeeAttached === "true") return;
  video.dataset.telebeeAttached = "true";
  ["play", "pause", "seeked", "ratechange", "ended"].forEach(eventName => {
    video.addEventListener(eventName, scheduleEventBroadcast, { passive: true });
  });
}

function state() {
  const video = findVideo();
  if (!video) return { found: false };
  return {
    found: true,
    paused: video.paused,
    time: video.currentTime,
    rate: video.playbackRate,
    readyState: video.readyState,
    error: video.error
      ? { code: video.error.code, message: video.error.message }
      : null
  };
}

/* ---------- Telling the extension about local changes ---------- */

function safeSend(message) {
  try {
    const result = chrome.runtime.sendMessage(message);
    result?.catch?.(() => {});
  } catch {}
}

function postToTop(message) {
  try { window.top.postMessage(message, "*"); } catch {}
}

function deliverState(playback) {
  safeSend({ type: "PLAYBACK_STATE", state: playback });
  if (isTop) local.onEvent?.(playback);
  else postToTop({ type: "TELEBEE_CHILD_EVENT", state: playback });
}

function reportError(error) {
  safeSend({ type: "PLAYBACK_ERROR", error });
  if (isTop) local.onError?.(error);
  else postToTop({ type: "TELEBEE_CHILD_ERROR", error });
}

// Coalesce bursts (e.g. pause + seeked + play while scrubbing) into one message
// carrying the final state.
function scheduleEventBroadcast() {
  clearTimeout(eventTimer);
  eventTimer = setTimeout(() => broadcastPlayback("event"), 150);
}

function broadcastPlayback(kind) {
  if (Date.now() < ignoreLocalUpdatesUntil) return;
  const current = state();
  if (!current.found) return;
  if (kind === "heartbeat" && current.paused) return;
  deliverState({ ...current, kind });
}

/* ---------- Applying remote changes ---------- */

function seekThreshold(message) {
  if (message.kind === "heartbeat") return 2.5;
  return message.action === "pause" ? 0.3 : 0.6;
}

function applyToVideo(video, message) {
  ignoreLocalUpdatesUntil = Date.now() + IGNORE_AFTER_APPLY_MS;

  if (typeof message.time === "number" && Number.isFinite(message.time)) {
    if (Math.abs(video.currentTime - message.time) > seekThreshold(message)) {
      const target = Math.max(0, message.time);
      try {
        if (video.readyState >= 1) {
          video.currentTime = target;
        } else {
          video.addEventListener("loadedmetadata", () => {
            video.currentTime = target;
          }, { once: true });
        }
      } catch (error) {
        reportError(`Seek failed: ${error.message}`);
      }
    }
  }

  if (typeof message.rate === "number" && Number.isFinite(message.rate) &&
      video.playbackRate !== message.rate) {
    video.playbackRate = message.rate;
  }

  if (message.action === "play" && video.paused) {
    video.muted = false;
    const playPromise = video.play();
    if (playPromise?.catch) {
      playPromise.catch(error => reportError(`Could not start video source: ${error.message}`));
    }
  }
  if (message.action === "pause" && !video.paused) video.pause();
}

function forwardToFrames(message) {
  for (const frame of document.querySelectorAll("iframe")) {
    try { frame.contentWindow?.postMessage(message, "*"); } catch {}
  }
}

// Returns true when `respond` will be called later.
function runSet(message, respond) {
  const video = findVideo();
  if (!video) {
    forwardToFrames({ type: "TELEBEE_SET_PLAYBACK", payload: message });
    return false;
  }

  let responseSent = false;
  const finish = response => {
    if (responseSent) return;
    responseSent = true;
    respond(response);
  };
  const apply = () => {
    applyToVideo(video, message);
    finish({ ok: true });
  };

  if (video.readyState === 0 || video.networkState === 3) {
    video.addEventListener("loadedmetadata", apply, { once: true });
    video.addEventListener("loadeddata", apply, { once: true });
    setTimeout(() => finish({ found: true, waiting: true }), 3000);
  } else {
    apply();
  }
  return true;
}

/* ---------- Desktop path: chrome.tabs messaging ---------- */

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  // Frames without a video stay silent so the frame that has one can answer.
  if (message.type === "GET_PLAYBACK") {
    const current = state();
    if (current.found) sendResponse(current);
    return;
  }
  if (message.type === "SET_PLAYBACK") return runSet(message, sendResponse);
});

/* ---------- Frame-to-frame path (embedded players, and the overlay) ---------- */

const pendingGets = new Map();
let getCounter = 0;

if (isTop) {
  // Ask the top frame for the playback of whichever frame has the video.
  local.getPlayback = () => new Promise(resolve => {
    const own = state();
    if (own.found) return resolve(own);
    const frames = document.querySelectorAll("iframe");
    if (!frames.length) return resolve({ found: false });
    const id = ++getCounter;
    pendingGets.set(id, resolve);
    forwardToFrames({ type: "TELEBEE_GET", id });
    setTimeout(() => {
      if (pendingGets.delete(id)) resolve({ found: false });
    }, 400);
  });
  local.setPlayback = message => { runSet(message, () => {}); };
}

window.addEventListener("message", event => {
  const data = event.data;
  if (!data || typeof data.type !== "string") return;

  if (data.type === "TELEBEE_SET_PLAYBACK") {
    const video = findVideo();
    if (video) applyToVideo(video, data.payload);
    else forwardToFrames(data);
  } else if (data.type === "TELEBEE_GET") {
    const current = state();
    if (current.found) postToTop({ type: "TELEBEE_STATE", id: data.id, state: current });
    else forwardToFrames(data);
  } else if (isTop && data.type === "TELEBEE_STATE") {
    const resolve = pendingGets.get(data.id);
    if (resolve) {
      pendingGets.delete(data.id);
      resolve(data.state);
    }
  } else if (isTop && data.type === "TELEBEE_CHILD_EVENT") {
    local.onEvent?.(data.state);
  } else if (isTop && data.type === "TELEBEE_CHILD_ERROR") {
    local.onError?.(data.error);
  }
});

/* ---------- Housekeeping ---------- */

new MutationObserver(() => {
  if (scanTimer) return;
  scanTimer = setTimeout(() => {
    scanTimer = null;
    findVideo();
  }, 500);
}).observe(document.documentElement, {
  childList: true,
  subtree: true
});

setInterval(() => broadcastPlayback("heartbeat"), HEARTBEAT_MS);
