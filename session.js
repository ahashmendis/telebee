// The whole call session: signaling socket, WebRTC call, playback sync and the
// local camera/microphone. It has no DOM, so the side panel and the pop-out
// window can both drive it.
//
// Events (via on()): "change" (state changed), "sync" (page playback status),
// "devices" (device list may have changed), "system" (text), "chat"
// ({ name, text, ts }), "error" (text), "replaced" (another window took over).

import { createCall } from "./call.js";
import { createSync } from "./sync.js";

export function createSession({ peerId, adapter }) {
  const state = {
    peerId,
    roomCode: "",
    serverUrl: "",
    name: "Guest",
    connection: "idle", // idle | connecting | open | reconnecting
    joined: false,
    partner: null, // { id, name, mic, camera }
    hostId: null,
    callState: "idle",
    localStream: null,
    remoteStream: null,
    mediaDenied: false,
    syncState: null,
    screenSharing: false, // we are sharing our screen
    partnerSharing: false, // partner is sharing theirs
    screenStream: null // the partner's screen, when they share
  };

  const listeners = new Set();
  const emit = (type, data) => { for (const listener of listeners) listener(type, data); };
  const changed = () => emit("change");

  let socket = null;
  let manualClose = true;
  let reconnectTimer = null;
  let reconnectDelay = 1000;
  let micDeviceId = "";
  let cameraDeviceId = "";

  const isHost = () => state.hostId === peerId;

  function send(message) {
    if (socket?.readyState !== WebSocket.OPEN) return false;
    socket.send(JSON.stringify(message));
    return true;
  }

  const call = createCall({
    send,
    onRemoteStream: stream => {
      state.remoteStream = stream;
      changed();
    },
    onState: callState => {
      state.callState = callState;
      changed();
    }
  });

  // Screen share rides on its own connection so it never disturbs the camera
  // call. The sharer always offers; the viewer answers.
  const screenCall = createCall({
    send: message => send({ ...message, channel: "screen" }),
    onRemoteStream: stream => {
      state.screenStream = stream;
      changed();
    },
    onState: () => {}
  });
  let screenLocal = null;

  const sync = createSync({
    send,
    isHost,
    adapter,
    onStatus: syncState => {
      state.syncState = syncState;
      emit("sync");
    }
  });

  /* ---------- Camera and microphone ---------- */

  function sendMediaState() {
    if (!state.partner) return;
    send({
      type: "media-state",
      mic: Boolean(state.localStream?.getAudioTracks()[0]?.enabled),
      camera: Boolean(state.localStream?.getVideoTracks()[0]?.enabled)
    });
  }

  async function enableMedia() {
    if (state.localStream) return true;
    if (!navigator.mediaDevices?.getUserMedia) {
      emit("system", "Camera and microphone are not available in this browser context.");
      return false;
    }
    // Join with the microphone only, switched off. The camera is not opened at
    // all until the user turns it on, so its light stays off.
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
      });
    } catch (error) {
      emit("system", error.name === "NotAllowedError"
        ? "Microphone permission was denied. You can still watch and chat."
        : error.message);
      state.mediaDenied = true;
      changed();
      return false;
    }
    state.mediaDenied = false;
    stream.getTracks().forEach(track => { track.enabled = false; });
    state.localStream = stream;
    call.setLocalTrack("audio", stream.getAudioTracks()[0] || null);
    call.setLocalTrack("video", stream.getVideoTracks()[0] || null);
    sendMediaState();
    changed();
    emit("devices");
    return true;
  }

  function stopMedia() {
    state.localStream?.getTracks().forEach(track => track.stop());
    state.localStream = null;
    changed();
  }

  async function toggleTrack(kind) {
    if (kind === "video") {
      const camera = state.localStream?.getVideoTracks()[0];
      if (!camera) {
        await replaceMediaTrack("video", cameraDeviceId); // turn the camera on
        return;
      }
      // Turning it off releases the camera completely, so its light goes out.
      camera.stop();
      state.localStream.removeTrack(camera);
      call.setLocalTrack("video", null);
      sendMediaState();
      changed();
      emit("devices");
      return;
    }
    if (!state.localStream) {
      // Retry after a failure (e.g. permission): the click means "turn it on".
      if (await enableMedia()) {
        const first = state.localStream.getAudioTracks()[0];
        if (first) first.enabled = true;
        sendMediaState();
        changed();
      }
      return;
    }
    const track = state.localStream.getAudioTracks()[0];
    if (!track) {
      await replaceMediaTrack(kind, "");
      return;
    }
    track.enabled = !track.enabled;
    sendMediaState();
    changed();
  }

  async function replaceMediaTrack(kind, deviceId) {
    const exact = deviceId ? { deviceId: { exact: deviceId } } : {};
    const constraints = kind === "audio"
      ? { audio: { ...exact, echoCancellation: true, noiseSuppression: true, autoGainControl: true } }
      : { video: { width: { ideal: 1280 }, height: { ideal: 720 }, ...exact } };

    try {
      const replacement = await navigator.mediaDevices.getUserMedia(constraints);
      const newTrack = kind === "audio"
        ? replacement.getAudioTracks()[0]
        : replacement.getVideoTracks()[0];
      if (!newTrack) return;

      if (!state.localStream) state.localStream = new MediaStream();
      const stream = state.localStream;
      const oldTrack = kind === "audio" ? stream.getAudioTracks()[0] : stream.getVideoTracks()[0];
      if (oldTrack) {
        newTrack.enabled = oldTrack.enabled;
        oldTrack.stop();
        stream.removeTrack(oldTrack);
      }
      stream.addTrack(newTrack);
      call.setLocalTrack(kind, newTrack);

      if (kind === "audio") micDeviceId = deviceId;
      else cameraDeviceId = deviceId;
      sendMediaState();
      changed();
      emit("devices");
    } catch (error) {
      emit("system", `Could not switch ${kind === "audio" ? "microphone" : "camera"}: ${error.message}`);
    }
  }

  async function listDevices() {
    if (!navigator.mediaDevices?.enumerateDevices) {
      return { mics: [], cameras: [], activeMic: "", activeCamera: "" };
    }
    const devices = await navigator.mediaDevices.enumerateDevices();
    const active = kind => state.localStream?.getTracks()
      .find(track => track.kind === kind)?.getSettings().deviceId || "";
    return {
      mics: devices.filter(item => item.kind === "audioinput"),
      cameras: devices.filter(item => item.kind === "videoinput"),
      activeMic: micDeviceId || active("audio"),
      activeCamera: cameraDeviceId || active("video")
    };
  }

  /* ---------- Screen share ---------- */

  function beginScreenCall() {
    if (!screenLocal || !state.partner) return;
    send({ type: "screen-start" });
    screenCall.start(state.partner.id, { initiator: true });
    screenCall.setLocalTrack("video", screenLocal.getVideoTracks()[0] || null);
    screenCall.setLocalTrack("audio", screenLocal.getAudioTracks()[0] || null);
  }

  async function startScreenShare() {
    if (screenLocal) return;
    if (!navigator.mediaDevices?.getDisplayMedia) {
      emit("system", "Screen sharing isn't supported on this device.");
      return;
    }
    try {
      screenLocal = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: { ideal: 30 } },
        audio: true
      });
    } catch {
      return; // cancelled
    }
    const video = screenLocal.getVideoTracks()[0];
    if (video) {
      video.contentHint = "motion";
      video.addEventListener("ended", () => stopScreenShare());
    }
    state.screenSharing = true;
    if (!screenLocal.getAudioTracks().length) {
      emit("system", "Sharing without sound. In Chrome, pick a browser tab and tick “Share tab audio”.");
    }
    changed();
    if (state.partner) beginScreenCall();
    else emit("system", "Screen share will start when your partner joins.");
  }

  function stopScreenShare() {
    if (!screenLocal) return;
    screenLocal.getTracks().forEach(track => track.stop());
    screenLocal = null;
    state.screenSharing = false;
    screenCall.stop();
    send({ type: "screen-stop" });
    changed();
  }

  function startCountdown() {
    send({ type: "countdown" });
    emit("countdown", { name: "You" });
  }

  /* ---------- Room connection ---------- */

  function join({ roomCode, serverUrl, name }) {
    state.roomCode = roomCode;
    state.serverUrl = serverUrl;
    state.name = name || "Guest";
    manualClose = false;
    reconnectDelay = 1000;
    openSocket();
  }

  function openSocket() {
    clearTimeout(reconnectTimer);
    if (socket) {
      const old = socket;
      socket = null;
      old.close();
    }
    const ws = new WebSocket(state.serverUrl);
    socket = ws;
    state.connection = state.joined ? "reconnecting" : "connecting";
    changed();

    ws.onopen = async () => {
      if (ws !== socket) return;
      reconnectDelay = 1000;
      const [tab, playback] = await Promise.all([sync.getActiveTab(), sync.getPlayback()]);
      send({
        type: "join",
        room: state.roomCode,
        peerId,
        name: state.name,
        url: tab?.url && /^https?:/i.test(tab.url) ? tab.url : "",
        playback: playback.found ? { ...playback, kind: "event" } : null
      });
    };

    ws.onmessage = async event => {
      if (ws !== socket) return;
      let message;
      try { message = JSON.parse(event.data); } catch { return; }
      try { await handleMessage(message); } catch (error) { console.error(error); }
    };

    ws.onclose = () => {
      if (ws !== socket) return;
      state.callState = "idle";
      if (manualClose) return;
      state.connection = "reconnecting";
      changed();
      reconnectTimer = setTimeout(openSocket, reconnectDelay);
      reconnectDelay = Math.min(reconnectDelay * 2, 10_000);
    };

    ws.onerror = () => {
      if (ws !== socket || state.joined) return;
      emit("error", "Could not reach the server. Check the Server URL in Settings.");
    };
  }

  function stopConnection() {
    manualClose = true;
    clearTimeout(reconnectTimer);
    const ws = socket;
    socket = null;
    ws?.close();
    call.stop();
    screenCall.stop();
    sync.stop();
  }

  async function handleMessage(message) {
    switch (message.type) {
      case "room-joined": {
        state.hostId = message.hostId;
        state.partner = message.peers[0]
          ? { ...message.peers[0], mic: true, camera: true }
          : null;
        state.joined = true;
        state.connection = "open";
        call.setIceServers(message.iceServers);
        screenCall.setIceServers(message.iceServers);
        sync.start();
        emit("system", state.partner
          ? `Joined room ${state.roomCode} with ${state.partner.name}`
          : `Joined room ${state.roomCode}`);
        changed();
        void enableMedia();
        if (state.partner) {
          call.start(state.partner.id, { initiator: false });
          sendMediaState();
          await sync.applyRoomState(message.state);
        }
        break;
      }
      case "peer-joined":
        state.partner = { id: message.peerId, name: message.name, mic: true, camera: true };
        state.callState = "connecting";
        emit("system", `${state.partner.name} joined`);
        call.start(state.partner.id, { initiator: true });
        sendMediaState();
        beginScreenCall();
        changed();
        break;
      case "peer-left":
        if (state.partner?.id !== message.peerId) break;
        emit("system", `${state.partner.name} left`);
        state.partner = null;
        state.hostId = message.hostId;
        state.callState = "idle";
        state.partnerSharing = false;
        call.stop();
        screenCall.stop();
        changed();
        break;
      case "screen-start":
        state.partnerSharing = true;
        if (state.partner) screenCall.start(state.partner.id, { initiator: false });
        changed();
        break;
      case "screen-stop":
        state.partnerSharing = false;
        screenCall.stop();
        changed();
        break;
      case "countdown":
        emit("countdown", { name: state.partner?.name || "Your partner" });
        break;
      case "host-changed":
        state.hostId = message.hostId;
        changed();
        break;
      case "signal":
        if (message.channel === "screen") await screenCall.handleSignal(message.from, message.signal);
        else await call.handleSignal(message.from, message.signal);
        break;
      case "chat":
        emit("chat", {
          name: message.name || state.partner?.name || "Guest",
          text: message.text,
          ts: message.ts
        });
        break;
      case "playback":
        await sync.applyRemote(message.state, message.state?.kind);
        break;
      case "navigate":
        await sync.openUrl(message.url);
        break;
      case "media-state":
        if (state.partner?.id === message.from) {
          state.partner.mic = message.mic;
          state.partner.camera = message.camera;
          changed();
        }
        break;
      case "room-full":
        stopConnection();
        state.connection = "idle";
        changed();
        emit("error", "That room already has two people.");
        break;
      case "replaced":
        // Another window (e.g. the pop-out) joined with our identity. Let it have the room.
        stopConnection();
        stopMedia();
        resetRoom();
        emit("replaced");
        break;
      default:
        break;
    }
  }

  function resetRoom() {
    state.joined = false;
    state.partner = null;
    state.hostId = null;
    state.callState = "idle";
    state.connection = "idle";
    state.syncState = null;
    state.partnerSharing = false;
    state.screenStream = null;
    changed();
  }

  function leave() {
    stopScreenShare();
    stopConnection();
    stopMedia();
    resetRoom();
  }

  function sendChat(text) {
    return send({ type: "chat", text });
  }

  async function syncToMe() {
    state.hostId = peerId;
    send({ type: "take-control" });
    changed();
    state.syncState = await sync.pushNow();
    emit("sync");
  }

  sync.subscribe({
    onState: playback => sync.handleLocalPlayback(playback),
    onError: error => emit("system", `Playback: ${error}`)
  });
  navigator.mediaDevices?.addEventListener("devicechange", () => emit("devices"));

  return {
    state,
    isHost,
    on(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    join,
    leave,
    enableMedia,
    toggleTrack,
    replaceMediaTrack,
    listDevices,
    sendChat,
    syncToMe,
    startScreenShare,
    stopScreenShare,
    startCountdown
  };
}
