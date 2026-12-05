// How the side panel and the mini window talk to the engine (engine.js). It
// returns an object shaped like createSession() from session.js, so the views
// do not care that the room actually lives in a hidden page.

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function openPort() {
  await chrome.runtime.sendMessage({ type: "telebee-ensure-engine" });
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const port = chrome.runtime.connect({ name: "telebee-view" });
    const hello = await new Promise(resolve => {
      const timer = setTimeout(() => resolve(null), 1500);
      port.onMessage.addListener(function first(message) {
        if (message.type !== "hello") return;
        port.onMessage.removeListener(first);
        clearTimeout(timer);
        resolve(message);
      });
      port.onDisconnect.addListener(() => { clearTimeout(timer); resolve(null); });
    });
    if (hello) return { port, hello };
    try { port.disconnect(); } catch {}
    await sleep(300);
  }
  throw new Error("Telebee's background page did not start.");
}

// The engine runs in a hidden page and cannot show a permission prompt, so the
// first time, a visible page asks for camera and microphone access.
async function ensureMediaPermission() {
  try {
    const granted = async name => (await navigator.permissions.query({ name })).state === "granted";
    if (await granted("camera") && await granted("microphone")) return;
  } catch {}
  let stream = null;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: true });
  } catch {
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); } catch {}
  }
  stream?.getTracks().forEach(track => track.stop());
}

export async function connectEngine({ windowId } = {}) {
  const { port, hello } = await openPort();
  const state = { ...hello.state, remoteStream: null, localStream: null };
  const listeners = new Set();
  const emit = (type, data) => { for (const listener of listeners) listener(type, data); };

  /* ---------- Commands ---------- */

  let counter = 0;
  const pending = new Map();
  function request(cmd, args = {}) {
    const id = ++counter;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      try {
        port.postMessage({ cmd, args, id });
      } catch (error) {
        pending.delete(id);
        reject(error);
      }
    });
  }

  /* ---------- Video from the engine ---------- */

  const pc = new RTCPeerConnection({ iceServers: [] });
  const remoteSlot = pc.addTransceiver("video", { direction: "recvonly" });
  const selfSlot = pc.addTransceiver("video", { direction: "recvonly" });
  state.remoteStream = new MediaStream([remoteSlot.receiver.track]);
  state.localStream = new MediaStream([selfSlot.receiver.track]);
  pc.onicecandidate = ({ candidate }) => {
    if (candidate) port.postMessage({ type: "pc-ice", candidate: candidate.toJSON() });
  };
  pc.setLocalDescription(undefined)
    .then(() => port.postMessage({ type: "pc-offer", sdp: pc.localDescription.toJSON() }))
    .catch(() => {});

  /* ---------- Messages from the engine ---------- */

  port.onMessage.addListener(async message => {
    if (message.reply) {
      const entry = pending.get(message.reply);
      pending.delete(message.reply);
      if (message.error) entry?.reject(new Error(message.error));
      else entry?.resolve(message.result);
    } else if (message.type === "snapshot") {
      Object.assign(state, message.state);
      emit("change");
    } else if (message.type === "event") {
      emit(message.kind, message.data);
    } else if (message.type === "pc-answer") {
      await pc.setRemoteDescription(message.sdp).catch(() => {});
    } else if (message.type === "pc-ice") {
      await pc.addIceCandidate(message.candidate).catch(() => {});
    }
  });

  port.onDisconnect.addListener(() => {
    Object.assign(state, { connection: "idle", joined: false, partner: null, callState: "idle" });
    emit("system", "Lost the connection to Telebee's background page. Open the panel again to reconnect.");
    emit("change");
  });

  window.addEventListener("pagehide", () => { pc.close(); });

  return {
    state,
    log: hello.log,
    ownChatEchoed: true, // our own messages arrive as events, like everyone else's
    isHost: () => state.hostId === state.peerId,
    on(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async join(args) {
      await ensureMediaPermission();
      return request("join", { ...args, windowId });
    },
    leave: () => request("leave"),
    toggleTrack: kind => request("toggleTrack", { kind }),
    replaceMediaTrack: (kind, deviceId) => request("replaceMediaTrack", { kind, deviceId }),
    listDevices: () => request("listDevices"),
    sendChat(text) {
      void request("sendChat", { text });
      return state.connection === "open";
    },
    syncToMe: () => request("syncToMe")
  };
}
