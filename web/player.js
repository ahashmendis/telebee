// The shared "screen" of the watch party: loads a link inside the page and, when
// the source has a player we can drive (YouTube, Vimeo, a video file), keeps
// play / pause / seek in sync. It exposes the same adapter shape the extension
// uses, so session.js and sync.js work unchanged.
//
//   getTab()            -> { url } of the loaded source
//   getPlayback()       -> { found, paused, time, rate }
//   setPlayback(...)    -> apply a remote play / pause / seek
//   navigate(url)       -> load a source
//   subscribe(handlers) -> local playback events and errors

const HEARTBEAT_MS = 5000;
const IGNORE_AFTER_APPLY_MS = 1500;
const READY_TIMEOUT_MS = 8000;
const HLS_URL = "https://cdn.jsdelivr.net/npm/hls.js@1.5.17/dist/hls.min.js";

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const scripts = new Map();
function loadScript(src) {
  if (!scripts.has(src)) {
    scripts.set(src, new Promise((resolve, reject) => {
      const element = document.createElement("script");
      element.src = src;
      element.onload = resolve;
      element.onerror = () => reject(new Error(`Could not load ${new URL(src).hostname}`));
      document.head.append(element);
    }));
  }
  return scripts.get(src);
}

/* ---------- What kind of link is this? ---------- */

export function detectSource(raw) {
  const text = String(raw || "").trim();
  if (!text) return null;
  let url;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;

  const host = url.hostname.replace(/^(www|m|music)\./, "");
  let youtubeId = null;
  if (host === "youtu.be") {
    youtubeId = url.pathname.slice(1).split("/")[0];
  } else if (host === "youtube.com" || host === "youtube-nocookie.com") {
    youtubeId = url.searchParams.get("v") ||
      url.pathname.match(/^\/(?:embed|shorts|live|v)\/([\w-]+)/)?.[1];
  }
  if (youtubeId && /^[\w-]{6,15}$/.test(youtubeId)) {
    return { kind: "youtube", id: youtubeId, url: url.href };
  }

  if (host === "vimeo.com" || host === "player.vimeo.com") {
    const id = url.pathname.match(/(\d{5,})/)?.[1];
    if (id) return { kind: "vimeo", id, url: url.href };
  }

  if (/\.(mp4|webm|ogv|mov|m3u8)$/i.test(url.pathname)) return { kind: "video", url: url.href };
  return { kind: "frame", url: url.href };
}

/* ---------- Controllers: one per kind of source ---------- */

function seekThreshold({ kind, action }) {
  if (kind === "heartbeat") return 2.5;
  return action === "pause" ? 0.3 : 0.6;
}

function videoController(host, source, notify, onError) {
  const video = document.createElement("video");
  video.controls = true;
  video.playsInline = true;
  video.preload = "auto";
  host.append(video);

  let hls = null;
  if (/\.m3u8$/i.test(new URL(source.url).pathname)) {
    if (video.canPlayType("application/vnd.apple.mpegurl")) {
      video.src = source.url;
    } else {
      loadScript(HLS_URL).then(() => {
        if (window.Hls?.isSupported()) {
          hls = new window.Hls();
          hls.loadSource(source.url);
          hls.attachMedia(video);
        } else {
          video.src = source.url;
        }
      }).catch(error => onError(error.message));
    }
  } else {
    video.src = source.url;
  }

  for (const name of ["play", "pause", "seeked", "ratechange", "ended"]) {
    video.addEventListener(name, notify, { passive: true });
  }
  video.addEventListener("error", () => onError("This video could not be played. The file may block other sites (CORS) or use an unsupported format."));

  const ready = new Promise(resolve => {
    video.addEventListener("loadedmetadata", resolve, { once: true });
    setTimeout(resolve, READY_TIMEOUT_MS);
  });

  return {
    ready,
    getPlayback: () => ({ found: true, paused: video.paused, time: video.currentTime, rate: video.playbackRate }),
    apply(message) {
      if (Number.isFinite(message.time) &&
          Math.abs(video.currentTime - message.time) > seekThreshold(message)) {
        video.currentTime = Math.max(0, message.time);
      }
      if (Number.isFinite(message.rate) && video.playbackRate !== message.rate) {
        video.playbackRate = message.rate;
      }
      if (message.action === "play" && video.paused) {
        video.play().catch(error => onError(`Could not start the video: ${error.message}. Tap play once.`));
      }
      if (message.action === "pause" && !video.paused) video.pause();
    },
    destroy() {
      hls?.destroy();
      video.remove();
    }
  };
}

let youtubeApi = null;
function loadYouTube() {
  if (!youtubeApi) {
    youtubeApi = new Promise((resolve, reject) => {
      if (window.YT?.Player) return resolve();
      window.onYouTubeIframeAPIReady = resolve;
      loadScript("https://www.youtube.com/iframe_api").catch(reject);
    });
  }
  return youtubeApi;
}

async function youtubeController(host, source, notify, onError) {
  await loadYouTube();
  const mount = document.createElement("div");
  mount.className = "fill";
  host.append(mount);

  const YT = window.YT;
  const player = await new Promise(resolve => {
    const created = new YT.Player(mount, {
      videoId: source.id,
      width: "100%",
      height: "100%",
      playerVars: { playsinline: 1, rel: 0, origin: location.origin },
      events: {
        onReady: () => resolve(created),
        onStateChange: notify,
        onPlaybackRateChange: notify,
        onError: event => onError(`YouTube could not play this video (code ${event.data}). It may not allow embedding.`)
      }
    });
  });

  // YouTube has no "seeked" event, so notice jumps in the playhead ourselves.
  let last = { time: player.getCurrentTime(), at: performance.now() };
  const seekWatcher = setInterval(() => {
    const now = performance.now();
    const time = player.getCurrentTime();
    const playing = player.getPlayerState() === YT.PlayerState.PLAYING;
    const expected = last.time + (playing ? ((now - last.at) / 1000) * player.getPlaybackRate() : 0);
    if (Math.abs(time - expected) > 1.5) notify();
    last = { time, at: now };
  }, 500);

  return {
    ready: Promise.resolve(),
    getPlayback() {
      const status = player.getPlayerState();
      return {
        found: true,
        paused: !(status === YT.PlayerState.PLAYING || status === YT.PlayerState.BUFFERING),
        time: player.getCurrentTime(),
        rate: player.getPlaybackRate()
      };
    },
    apply(message) {
      if (Number.isFinite(message.time) &&
          Math.abs(player.getCurrentTime() - message.time) > seekThreshold(message)) {
        player.seekTo(Math.max(0, message.time), true);
      }
      if (Number.isFinite(message.rate) && player.getPlaybackRate() !== message.rate) {
        player.setPlaybackRate(message.rate);
      }
      if (message.action === "play") player.playVideo();
      if (message.action === "pause") player.pauseVideo();
    },
    destroy() {
      clearInterval(seekWatcher);
      player.destroy();
    }
  };
}

async function vimeoController(host, source, notify, onError) {
  await loadScript("https://player.vimeo.com/api/player.js");
  const mount = document.createElement("div");
  mount.className = "fill";
  host.append(mount);

  const player = new window.Vimeo.Player(mount, { id: Number(source.id), playsinline: true });
  const cache = { paused: true, time: 0, rate: 1 };
  player.on("play", () => { cache.paused = false; notify(); });
  player.on("pause", () => { cache.paused = true; notify(); });
  player.on("timeupdate", data => { cache.time = data.seconds; });
  player.on("seeked", data => { cache.time = data.seconds; notify(); });
  player.on("playbackratechange", data => { cache.rate = data.playbackRate; notify(); });
  player.on("error", data => onError(`Vimeo could not play this video: ${data.message || "unknown error"}`));
  await player.ready();

  return {
    ready: Promise.resolve(),
    getPlayback: () => ({ found: true, ...cache }),
    apply(message) {
      if (Number.isFinite(message.time) &&
          Math.abs(cache.time - message.time) > seekThreshold(message)) {
        player.setCurrentTime(Math.max(0, message.time)).catch(() => {});
      }
      if (Number.isFinite(message.rate) && cache.rate !== message.rate) {
        player.setPlaybackRate(message.rate).catch(() => {});
      }
      if (message.action === "play") player.play().catch(error => onError(`Could not start the video: ${error.message}. Tap play once.`));
      if (message.action === "pause") player.pause().catch(() => {});
    },
    destroy() {
      player.destroy().catch(() => {});
    }
  };
}

// Any other website. The browser won't let us read or control a page from
// another site, so this is display only; use the countdown or a screen share.
function frameController(host, source) {
  const frame = document.createElement("iframe");
  frame.src = source.url;
  frame.allow = "autoplay; fullscreen; encrypted-media; picture-in-picture; clipboard-write";
  frame.allowFullscreen = true;
  frame.title = "Shared page";
  host.append(frame);
  return {
    ready: Promise.resolve(),
    getPlayback: () => ({ found: false }),
    apply() {},
    destroy() { frame.remove(); }
  };
}

/* ---------- The player ---------- */

export function createWebPlayer({ host, onChange }) {
  let current = null; // { source, controller, ready }
  let handlers = null;
  let ignoreUntil = 0;
  let eventTimer = null;

  const reportError = message => handlers?.onError?.(message);

  function emitState(kind) {
    const controller = current?.controller;
    if (!handlers || !controller || Date.now() < ignoreUntil) return;
    const playback = controller.getPlayback();
    if (!playback.found) return;
    if (kind === "heartbeat" && playback.paused) return;
    handlers.onState({ ...playback, kind });
  }

  // Coalesce bursts of player events into one message.
  function notify() {
    clearTimeout(eventTimer);
    eventTimer = setTimeout(() => emitState("event"), 150);
  }

  setInterval(() => emitState("heartbeat"), HEARTBEAT_MS);

  function destroyCurrent() {
    current?.controller?.destroy();
    current = null;
    host.replaceChildren();
  }

  async function load(raw) {
    const source = detectSource(raw);
    if (!source) {
      reportError("That doesn't look like a valid link.");
      return null;
    }
    if (current?.source.url === source.url) return source;

    destroyCurrent();
    const entry = { source, controller: null, ready: null };
    current = entry;

    const create = source.kind === "youtube" ? youtubeController
      : source.kind === "vimeo" ? vimeoController
      : source.kind === "video" ? videoController
      : frameController;

    entry.ready = (async () => {
      try {
        const controller = await create(host, source, notify, reportError);
        if (current !== entry) return controller.destroy();
        entry.controller = controller;
        await controller.ready;
      } catch (error) {
        reportError(error.message);
      }
    })();

    onChange?.(source);
    await Promise.race([entry.ready, sleep(READY_TIMEOUT_MS)]);
    return source;
  }

  function clear() {
    destroyCurrent();
    onChange?.(null);
  }

  const adapter = {
    async getTab() {
      return current ? { url: current.source.url } : undefined;
    },
    async getPlayback() {
      return current?.controller?.getPlayback() ?? { found: false };
    },
    async setPlayback(payload) {
      const entry = current;
      if (!entry) return;
      await entry.ready;
      if (current !== entry || !entry.controller) return;
      // Routine heartbeat corrections must not swallow the user's next action.
      if (payload.kind !== "heartbeat") ignoreUntil = Date.now() + IGNORE_AFTER_APPLY_MS;
      entry.controller.apply(payload);
    },
    async navigate(url) {
      await load(url);
    },
    subscribe(next) {
      handlers = next;
      return () => { if (handlers === next) handlers = null; };
    }
  };

  return {
    adapter,
    load,
    clear,
    get source() { return current?.source || null; }
  };
}
