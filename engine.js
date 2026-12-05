// The Telebee engine: a hidden (offscreen) page that owns the room connection,
// the WebRTC call, the camera/microphone and the playback sync. The side panel
// and the mini window are only views: they connect here over a port, mirror the
// state, send commands, and get the video through a local loopback connection.
// Closing either of them never touches the call.

import { createSession } from "./session.js";

const peerId = crypto.randomUUID();
let windowId = null;
const LOG_LIMIT = 300;

/* ---------- The browser window being synced ---------- */

// Offscreen pages only have chrome.runtime, so tab access goes through the
// background service worker.
function ask(op, args = {}) {
  return chrome.runtime.sendMessage({ target: "telebee-bg", op, windowId, ...args });
}

const adapter = {
  getTab: () => ask("getTab"),
  async getPlayback() { return (await ask("getPlayback")) || { found: false }; },
  setPlayback: payload => ask("setPlayback", { payload }),
  navigate: url => ask("navigate", { url }),
  subscribe({ onState, onError }) {
    const listener = (message, sender) => {
      if (message?.target) return;
      // Ignore videos in background tabs or other windows.
      if (sender?.tab && (!sender.tab.active || (windowId && sender.tab.windowId !== windowId))) return;
      if (message.type === "PLAYBACK_STATE") onState(message.state);
      else if (message.type === "PLAYBACK_ERROR") onError(message.error);
    };
    chrome.runtime.onMessage.addListener(listener);
    return () => chrome.runtime.onMessage.removeListener(listener);
  }
};

const session = createSession({ peerId, adapter });
const { state } = session;

/* ---------- Sound plays here, so it survives closing every window ---------- */

const audio = document.querySelector("#audio");
function bindAudio() {
  if (audio.srcObject === state.remoteStream) return;
  audio.srcObject = state.remoteStream;
  if (state.remoteStream) audio.play().catch(() => queueSnapshot());
}
audio.addEventListener("playing", () => queueSnapshot());

/* ---------- Views ---------- */

const views = new Set();
const log = [];

function snapshot() {
  const track = item => (item ? { present: true, enabled: item.enabled } : { present: false, enabled: false });
  const { localStream, remoteStream, screenStream, ...rest } = state;
  return {
    ...rest,
    windowId,
    audioPlaying: !audio.paused && audio.readyState > 2,
    isHost: session.isHost(),
    localMic: track(localStream?.getAudioTracks()[0]),
    localCam: track(localStream?.getVideoTracks()[0]),
    remoteHasVideo: Boolean(remoteStream?.getVideoTracks().length)
  };
}

function broadcast(message) {
  for (const view of views) {
    try { view.port.postMessage(message); } catch {}
  }
}

let snapshotQueued = false;
function queueSnapshot() {
  bindAudio();
  for (const view of views) void fillSlots(view);
  if (snapshotQueued) return;
  snapshotQueued = true;
  queueMicrotask(() => {
    snapshotQueued = false;
    broadcast({ type: "snapshot", state: snapshot() });
  });
}

function addLog(kind, data) {
  const entry = { kind, data, ts: Date.now() };
  log.push(entry);
  if (log.length > LOG_LIMIT) log.shift();
  broadcast({ type: "event", ...entry });
}

session.on((type, data) => {
  if (type === "change" || type === "sync") queueSnapshot();
  else if (type === "system") addLog("system", data);
  else if (type === "chat") addLog("chat", { ...data, mine: false });
  else if (type === "error" || type === "devices" || type === "replaced") broadcast({ type: "event", kind: type, data });
});

/* ---------- Video to the views: a loopback connection per view ---------- */

// Streams cannot cross between extension pages, so each view opens a local
// connection to us and receives two video tracks: the partner and the self view.
function wantedTracks() {
  return [
    state.remoteStream?.getVideoTracks()[0] || null,
    state.localStream?.getVideoTracks()[0] || null
  ];
}

async function fillSlots(view) {
  if (!view.senders) return;
  const tracks = wantedTracks();
  for (let index = 0; index < view.senders.length; index += 1) {
    if (view.current[index] === tracks[index]) continue;
    view.current[index] = tracks[index];
    try { await view.senders[index].replaceTrack(tracks[index]); } catch {}
  }
}

async function handleOffer(view, sdp) {
  view.pc?.close();
  const pc = new RTCPeerConnection({ iceServers: [] });
  view.pc = pc;
  view.senders = null;
  pc.onicecandidate = ({ candidate }) => {
    if (candidate) view.port.postMessage({ type: "pc-ice", candidate: candidate.toJSON() });
  };
  await pc.setRemoteDescription(sdp);
  for (const transceiver of pc.getTransceivers()) transceiver.direction = "sendonly";
  await pc.setLocalDescription(await pc.createAnswer());
  view.senders = pc.getTransceivers().map(item => item.sender);
  view.current = view.senders.map(() => undefined);
  view.port.postMessage({ type: "pc-answer", sdp: pc.localDescription.toJSON() });
  await fillSlots(view);
}

/* ---------- Commands from the views ---------- */

const plainDevices = list => list.map(({ deviceId, label }) => ({ deviceId, label }));

const commands = {
  join({ roomCode, serverUrl, name, windowId: fromWindow }) {
    if (fromWindow) windowId = fromWindow;
    if (state.connection !== "idle") session.leave();
    log.length = 0;
    session.join({ roomCode, serverUrl, name });
  },
  leave() {
    session.leave();
    log.length = 0;
    broadcast({ type: "event", kind: "left" });
    queueSnapshot();
  },
  toggleTrack: ({ kind }) => session.toggleTrack(kind),
  replaceMediaTrack: ({ kind, deviceId }) => session.replaceMediaTrack(kind, deviceId),
  syncToMe: () => session.syncToMe(),
  sendChat({ text }) {
    const ok = session.sendChat(text);
    if (ok) addLog("chat", { name: "You", text, ts: Date.now(), mine: true });
    return ok;
  },
  async listDevices() {
    const { mics, cameras, activeMic, activeCamera } = await session.listDevices();
    return { mics: plainDevices(mics), cameras: plainDevices(cameras), activeMic, activeCamera };
  }
};

function attach(port) {
  const view = { port, pc: null, senders: null, current: [], queue: Promise.resolve() };
  views.add(view);
  port.postMessage({ type: "hello", state: snapshot(), log });

  port.onMessage.addListener(message => {
    if (message.cmd) {
      Promise.resolve()
        .then(() => commands[message.cmd]?.(message.args || {}))
        .then(
          result => port.postMessage({ reply: message.id, result }),
          error => port.postMessage({ reply: message.id, error: String(error?.message || error) })
        );
      return;
    }
    // Loopback signaling is handled one message at a time, in order.
    view.queue = view.queue.then(async () => {
      if (message.type === "pc-offer") await handleOffer(view, message.sdp);
      else if (message.type === "pc-ice" && view.pc) await view.pc.addIceCandidate(message.candidate).catch(() => {});
    }).catch(() => {});
  });

  port.onDisconnect.addListener(() => {
    view.pc?.close();
    views.delete(view);
  });
}

chrome.runtime.onConnect.addListener(port => {
  if (port.name === "telebee-view") attach(port);
});
