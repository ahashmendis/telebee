import { createSession } from "./session.js";
import { createChromeAdapter } from "./sync.js";
import { createBridge, createBridgeAdapter } from "./bridge.js";
import { stageEls, renderStage } from "./stage.js";

const $ = selector => document.querySelector(selector);
const DEFAULT_SERVER = "ws://127.0.0.1:3001";

function safeGet(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}
function safeSet(key, value) {
  try { localStorage.setItem(key, value); } catch {}
}

/* ---------- Start-up ---------- */

// Two ways to run this page:
//  - side panel (desktop Chrome): chrome.tabs drives the page, and it can pop out;
//  - overlay (?mode=overlay, iPad): embedded in the page by overlay.js, which
//    reaches the page for us and lets us shrink to a mini player.
const overlayMode = new URLSearchParams(location.search).get("mode") === "overlay";
document.body.classList.toggle("overlay", overlayMode);

const RESUME_MAX_AGE_MS = 30_000;
let currentWindow = null;
let bridge = null;
let adapter;
let resume = null; // pop-out (or a page reload) handed the call back to us
let popped = null; // call is currently running in the pop-out

if (overlayMode) {
  bridge = createBridge();
  adapter = createBridgeAdapter(bridge);
  const record = await bridge.call("resume-get").catch(() => null);
  if (record && Date.now() - record.at < RESUME_MAX_AGE_MS) resume = record;
} else {
  currentWindow = await chrome.windows.getCurrent();
  adapter = createChromeAdapter(currentWindow.id);
  const stored = (await chrome.storage.session.get("popout")).popout;
  if (stored) {
    if (stored.redock) {
      resume = stored;
      await chrome.storage.session.remove("popout");
    } else {
      const alive = stored.popoutWindowId
        ? await chrome.windows.get(stored.popoutWindowId).then(() => true, () => false)
        : true; // the pop-out is still starting up
      if (alive) popped = stored;
      else await chrome.storage.session.remove("popout");
    }
  }
}

const peerId = (resume || popped)?.peerId || crypto.randomUUID();
const session = createSession({ peerId, adapter });
const { state } = session;

let displayName = safeGet("telebeeName") || "";
let unread = 0;

const els = { ...stageEls(), roomInput: $("#roomCode"), nameInput: $("#displayName"), serverInput: $("#serverUrl") };

/* ---------- Rendering ---------- */

function randomRoom() {
  return Math.random().toString(36).slice(2, 8).toUpperCase().padEnd(6, "X");
}

function setView(view) {
  $("#joinView").hidden = view !== "join";
  $("#roomView").hidden = view !== "room";
  $("#poppedView").hidden = view !== "popped";
}

function setConn(kind, text) {
  $("#conn").dataset.state = kind;
  $("#status").textContent = text;
}

function renderStatus() {
  if (state.connection === "idle") return setConn("idle", "Not connected");
  if (state.connection === "connecting") return setConn("connecting", "Connecting…");
  if (state.connection === "reconnecting") return setConn("connecting", "Reconnecting…");
  if (!state.partner) return setConn("ok", "Waiting for partner");
  if (state.callState === "connected") return setConn("ok", `With ${state.partner.name}`);
  if (state.callState === "failed") return setConn("error", "Call failed, retrying…");
  return setConn("connecting", "Connecting call…");
}

function renderRole() {
  const badge = $("#roleBadge");
  badge.hidden = !state.partner && !session.isHost();
  badge.textContent = session.isHost() ? "Host" : "Following";
  badge.title = session.isHost()
    ? "Your play, pause and seek keep the room in sync"
    : "You follow your partner's playback";
}

function formatTime(seconds) {
  const total = Math.max(0, Math.round(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = value => String(value).padStart(2, "0");
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

function renderSyncStatus() {
  const line = $(".syncline");
  const sync = state.syncState;
  if (!sync?.found) {
    $("#syncText").textContent = "No video detected on this page";
    line.classList.remove("active");
    return;
  }
  $("#syncText").textContent = `${sync.paused ? "Paused" : "Playing"} · ${formatTime(sync.time)}`;
  line.classList.toggle("active", Boolean(state.partner));
}

function render() {
  if (!popped) setView(state.joined ? "room" : "join");
  if (mini && !state.joined) setMini(false);
  if (overlayMode && state.joined && Date.now() - lastResumeSave > 5000) saveResume();
  $("#roomLabel").textContent = state.roomCode;
  renderStatus();
  renderRole();
  renderStage(state, els);
  renderSyncStatus();
}

async function renderDevices() {
  const { mics, cameras, activeMic, activeCamera } = await session.listDevices();
  const fill = (select, devices, fallback, empty, active) => {
    select.innerHTML = "";
    for (const device of devices) select.add(new Option(device.label || fallback, device.deviceId));
    if (!select.options.length) select.add(new Option(empty, ""));
    select.value = active || select.options[0].value;
  };
  fill($("#micSelect"), mics, "Microphone", "No microphone found", activeMic);
  fill($("#cameraSelect"), cameras, "Camera", "No camera found", activeCamera);
}

function addSystem(text) {
  const item = document.createElement("div");
  item.className = "msg system";
  item.textContent = text;
  $("#messages").append(item);
  $("#messages").scrollTop = $("#messages").scrollHeight;
}

function addChat(name, text, ts, mine) {
  const item = document.createElement("div");
  item.className = mine ? "msg mine" : "msg";
  const meta = document.createElement("span");
  meta.className = "meta";
  const time = new Date(ts || Date.now()).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  meta.textContent = mine ? time : `${name} · ${time}`;
  item.append(meta, document.createTextNode(text));
  $("#messages").append(item);
  $("#messages").scrollTop = $("#messages").scrollHeight;
}

function setUnread(count) {
  unread = count;
  const badge = $("#unread");
  badge.hidden = count === 0;
  badge.textContent = count > 9 ? "9+" : String(count);
}

function showJoinError(text) {
  const error = $("#joinError");
  error.textContent = text;
  error.hidden = !text;
}

/* ---------- Joining, leaving, popping out ---------- */

function connectRoom() {
  const roomCode = els.roomInput.value.trim().toUpperCase();
  if (!roomCode) return showJoinError("Enter a room code or press New.");

  const serverUrl = els.serverInput.value.trim().replace(/\/$/, "");
  if (!/^wss?:\/\//i.test(serverUrl)) {
    return showJoinError("Server URL must start with ws:// or wss:// (see Settings).");
  }
  displayName = els.nameInput.value.trim();
  safeSet("telebeeServerUrl", serverUrl);
  safeSet("telebeeName", displayName);
  showJoinError("");
  session.join({ roomCode, serverUrl, name: displayName });
}

function leaveRoom() {
  session.leave();
  clearResume();
  $("#messages").innerHTML = "";
  setUnread(0);
  document.body.classList.remove("chat-hidden");
  $("#chatToggle").setAttribute("aria-pressed", "true");
  render();
}

// Overlay mode: the "pop out" button shrinks the panel to a mini player in place.
let mini = false;
function setMini(next) {
  mini = next;
  document.body.classList.toggle("mini", mini);
  const button = $("#popoutBtn");
  const label = mini ? "Expand" : "Shrink to mini player";
  button.setAttribute("aria-label", label);
  button.title = label;
  bridge?.call("layout", { mode: mini ? "mini" : "full" }).catch(() => {});
  saveResume();
}

let lastResumeSave = 0;
function saveResume() {
  if (!bridge || !state.joined) return;
  lastResumeSave = Date.now();
  bridge.call("resume-set", {
    value: {
      roomCode: state.roomCode,
      serverUrl: state.serverUrl,
      name: state.name,
      peerId,
      layout: mini ? "mini" : "full",
      at: Date.now()
    }
  }).catch(() => {});
}

function clearResume() {
  if (!bridge) return;
  bridge.call("resume-clear").catch(() => {});
  if (mini) setMini(false);
}

async function popOut() {
  if (overlayMode) return setMini(!mini);
  const { roomCode, serverUrl, name } = state;
  await chrome.storage.session.set({
    popout: { roomCode, serverUrl, name, peerId, windowId: currentWindow.id }
  });
  // Open the pop-out first, then let go: it joins with our identity, so the
  // partner sees the same person reconnecting rather than leaving. We only close
  // this panel once the pop-out says it is in the room; if it never does, stay.
  let created;
  try {
    created = await chrome.windows.create({
      url: chrome.runtime.getURL("popout.html"),
      type: "popup",
      width: 360,
      height: 280,
      focused: true
    });
  } catch (error) {
    await chrome.storage.session.remove("popout");
    addSystem(`The pop-out window could not open (${error.message}). You are still in the room here.`);
    return;
  }

  const deadline = Date.now() + 8000;
  let ready = false;
  while (Date.now() < deadline && !ready) {
    await new Promise(resolve => setTimeout(resolve, 250));
    const { popout } = await chrome.storage.session.get("popout");
    ready = Boolean(popout?.ready);
  }
  if (!ready) {
    try { await chrome.windows.remove(created.id); } catch {}
    await chrome.storage.session.remove("popout");
    addSystem("The pop-out window did not start in time. You are still in the room here.");
    return;
  }
  session.leave();
  window.close();
}

async function dockFromPopout() {
  if (!popped) return;
  if (popped.popoutWindowId) {
    try { await chrome.windows.remove(popped.popoutWindowId); } catch {}
  }
  await chrome.storage.session.remove("popout");
  const info = popped;
  popped = null;
  els.roomInput.value = info.roomCode;
  els.nameInput.value = info.name || displayName;
  els.serverInput.value = info.serverUrl;
  session.join({ roomCode: info.roomCode, serverUrl: info.serverUrl, name: info.name });
  render();
}

/* ---------- Wiring ---------- */

els.roomInput.value = randomRoom();
els.nameInput.value = displayName;
els.serverInput.value = safeGet("telebeeServerUrl") || DEFAULT_SERVER;

session.on((type, data) => {
  if (type === "change") render();
  else if (type === "sync") renderSyncStatus();
  else if (type === "devices") void renderDevices();
  else if (type === "system") addSystem(data);
  else if (type === "error") showJoinError(data);
  else if (type === "replaced") {
    showJoinError("This room was opened in another window.");
    clearResume();
    render();
  } else if (type === "chat") {
    addChat(data.name, data.text, data.ts, false);
    if (document.body.classList.contains("chat-hidden")) setUnread(unread + 1);
  }
});

$("#joinBtn").addEventListener("click", connectRoom);
$("#genBtn").addEventListener("click", () => { els.roomInput.value = randomRoom(); });
$("#leaveBtn").addEventListener("click", leaveRoom);
$("#popoutBtn").addEventListener("click", () => void popOut());
$("#dockBtn").addEventListener("click", () => void dockFromPopout());
els.micBtn.addEventListener("click", () => session.toggleTrack("audio"));
els.cameraBtn.addEventListener("click", () => session.toggleTrack("video"));
$("#syncBtn").addEventListener("click", () => session.syncToMe());
$("#micSelect").addEventListener("change", event => {
  if (event.target.value) void session.replaceMediaTrack("audio", event.target.value);
});
$("#cameraSelect").addEventListener("change", event => {
  if (event.target.value) void session.replaceMediaTrack("video", event.target.value);
});

$("#chatToggle").addEventListener("click", () => {
  const hidden = document.body.classList.toggle("chat-hidden");
  $("#chatToggle").setAttribute("aria-pressed", String(!hidden));
  if (!hidden) {
    setUnread(0);
    $("#messages").scrollTop = $("#messages").scrollHeight;
    $("#chatInput").focus();
  }
});

$("#settingsToggle").addEventListener("click", event => {
  const panel = $("#settingsPanel");
  panel.hidden = !panel.hidden;
  event.currentTarget.setAttribute("aria-expanded", String(!panel.hidden));
  if (!panel.hidden) void renderDevices();
});

$("#copyBtn").addEventListener("click", async event => {
  const button = event.currentTarget;
  try {
    await navigator.clipboard.writeText(state.roomCode);
    button.textContent = "Copied!";
  } catch {
    button.textContent = "Copy failed";
  }
  setTimeout(() => { button.textContent = "Copy code"; }, 1500);
});

els.roomInput.addEventListener("input", event => {
  els.roomInput.value = els.roomInput.value.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (event.inputType === "insertFromPaste" && els.roomInput.value.length === 6) connectRoom();
});
els.roomInput.addEventListener("keydown", event => { if (event.key === "Enter") connectRoom(); });
els.nameInput.addEventListener("keydown", event => { if (event.key === "Enter") connectRoom(); });

$("#chatForm").addEventListener("submit", event => {
  event.preventDefault();
  const input = $("#chatInput");
  const text = input.value.trim();
  if (!text) return;
  if (session.sendChat(text)) {
    addChat(displayName || "You", text, Date.now(), true);
    input.value = "";
  } else {
    addSystem("Not connected. Message not sent.");
  }
});

if (overlayMode) setInterval(saveResume, 10_000);

if (popped) setView("popped");
else setView("join");
render();

// The pop-out (or a page reload in overlay mode) handed the call back: rejoin
// with the same identity.
if (resume) {
  if (overlayMode && resume.layout === "mini") setMini(true);
  els.roomInput.value = resume.roomCode;
  els.nameInput.value = resume.name || displayName;
  els.serverInput.value = resume.serverUrl;
  session.join({ roomCode: resume.roomCode, serverUrl: resume.serverUrl, name: resume.name });
}
