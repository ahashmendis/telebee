import { createSession } from "./session.js";
import { stageEls, renderStage, bindStream } from "./stage.js";
import { createWebPlayer, detectSource } from "./player.js";
import { cloudEnabled, startCloudBrowser } from "./cloud.js";

const $ = selector => document.querySelector(selector);
const config = window.TELEBEE_CONFIG || {};

function safeGet(store, key) {
  try { return store.getItem(key); } catch { return null; }
}
function safeSet(store, key, value) {
  try { store.setItem(key, value); } catch {}
}

/* ---------- Identity, room and server ---------- */

const inviteMatch = location.pathname.match(/^\/r\/([A-Za-z0-9]{3,12})\/?$/);
const inviteCode = inviteMatch ? inviteMatch[1].toUpperCase() : "";

const defaultServer = config.serverUrl ||
  `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}`;
let serverUrl = new URLSearchParams(location.search).get("server") ||
  safeGet(localStorage, "telebeeServerUrl") || defaultServer;
let displayName = safeGet(localStorage, "telebeeName") || "";

// Per tab, so a refresh keeps the same identity in the room.
let peerId = safeGet(sessionStorage, "telebeePeer");
if (!peerId) {
  peerId = crypto.randomUUID();
  safeSet(sessionStorage, "telebeePeer", peerId);
}

const wrap = $("#wrap");
const els = stageEls();
els.screenVideo = $("#screenVideo");
let unread = 0;
let flashTimer = null;
let flashing = false;

const player = createWebPlayer({ host: $("#content"), onChange: renderSource });
const session = createSession({ peerId, adapter: player.adapter });
const { state } = session;

/* ---------- Start page and recently watched ---------- */

const DEFAULT_HOME = "https://koddo.to";
const RECENT_MAX = 12;
let homeUrl = safeGet(localStorage, "telebeeHome") || DEFAULT_HOME;

function readRecent() {
  try {
    const list = JSON.parse(safeGet(localStorage, "telebeeRecent") || "[]");
    return Array.isArray(list) ? list.filter(item => item && typeof item.url === "string") : [];
  } catch {
    return [];
  }
}

function recentLabel(url) {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.replace(/^www\./, "");
    const path = (parsed.pathname + parsed.search).replace(/\/$/, "");
    return path && path !== "/" ? `${host}${path}` : host;
  } catch {
    return url;
  }
}

function rememberRecent(url) {
  const sameAsHome = (() => { try { return new URL(url).href === new URL(homeUrl).href; } catch { return false; } })();
  if (!sameAsHome) {
    const list = [{ url, at: Date.now() }, ...readRecent().filter(item => item.url !== url)].slice(0, RECENT_MAX);
    safeSet(localStorage, "telebeeRecent", JSON.stringify(list));
  }
  renderRecent();
}

function renderRecent() {
  const box = $("#recent");
  box.replaceChildren();
  const add = (label, url, className) => {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = label;
    button.title = url;
    if (className) button.className = className;
    button.addEventListener("click", () => openSource(url));
    box.append(button);
  };
  add(`⌂ ${recentLabel(homeUrl)}`, homeUrl, "home-chip");
  for (const item of readRecent()) add(recentLabel(item.url), item.url);
}

async function openSource(value) {
  const source = await player.load(value);
  if (source) {
    render();
    void session.syncToMe(); // tell the room what we are watching
  }
}

/* ---------- Home ---------- */

const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no look-alikes

function randomRoom() {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return [...bytes].map(byte => CODE_ALPHABET[byte % CODE_ALPHABET.length]).join("");
}

function showHomeError(text) {
  const error = $("#homeError");
  error.textContent = text;
  error.hidden = !text;
}

$("#displayName").value = displayName;
$("#serverUrl").value = serverUrl;

if (inviteCode) {
  $("#homeTitle").textContent = "You're invited";
  $("#homeLead").textContent = `Join room ${inviteCode} to watch together.`;
  $("#createBlock").hidden = true;
  $("#inviteBlock").hidden = false;
}

function checkedServer(raw) {
  const url = raw.trim().replace(/\/$/, "");
  if (!/^wss?:\/\//i.test(url)) return { error: "The server address must start with wss:// (or ws:// on your own network)." };
  if (location.protocol === "https:" && /^ws:\/\//i.test(url) && !/^ws:\/\/(localhost|127\.0\.0\.1)/i.test(url)) {
    return { error: "This site is secure, so the server address must start with wss://" };
  }
  return { url };
}

function enterRoom(code) {
  const server = checkedServer($("#serverUrl").value);
  if (server.error) {
    $("#serverUrl").closest("details").open = true;
    return showHomeError(server.error);
  }
  showHomeError("");
  serverUrl = server.url;
  displayName = $("#displayName").value.trim();
  safeSet(localStorage, "telebeeName", displayName);
  if (serverUrl === defaultServer) localStorage.removeItem("telebeeServerUrl");
  else safeSet(localStorage, "telebeeServerUrl", serverUrl);

  if (location.pathname !== `/r/${code}`) history.pushState({}, "", `/r/${code}`);
  $("#homeView").hidden = true;
  $("#roomView").hidden = false;
  $("#roomLabel").textContent = code;
  $("#settingsServer").value = serverUrl;
  session.join({ roomCode: code, serverUrl, name: displayName || "Guest" });
  render();

  renderRecent();
  void openStage(code);
}

/* ---------- The stage: shared cloud browser if the server has one, else a page ---------- */

let cloud = { status: "idle", handle: null };

async function openStage(code) {
  cloud = { status: "checking", handle: null, code };
  if (await cloudEnabled(serverUrl)) {
    cloud.status = "waiting"; // starts once we are connected to the room
    maybeStartCloud();
    return;
  }
  cloud.status = "off";
  // Open the start page straight away; a partner's current page replaces it on join.
  void player.load(homeUrl).then(() => render());
}

function maybeStartCloud() {
  if (cloud.status !== "waiting") return;
  if (state.connection !== "open") return; // the server only trusts people already in the room
  cloud.status = "starting";
  const host = $("#cloud");
  host.hidden = false;
  $("#roomView").classList.add("cloud-mode");
  wrap.dataset.hasContent = "true";
  flash("Starting the shared browser…", 20000);
  startCloudBrowser({
    host, serverUrl, room: cloud.code, peerId,
    onDisconnect: reason => flash(reason === "kick" ? "The shared browser was closed." : "The shared browser disconnected.")
  }).then(handle => {
    cloud.handle = handle;
    cloud.status = "on";
    flashing = false;
    render();
  }).catch(error => {
    cloud.status = "failed";
    host.hidden = true;
    $("#roomView").classList.remove("cloud-mode");
    flash(`${error.message} Opening the start page instead.`);
    void player.load(homeUrl).then(() => render());
  });
}

$("#createBtn").addEventListener("click", () => enterRoom(randomRoom()));
$("#joinInviteBtn").addEventListener("click", () => enterRoom(inviteCode));
function joinTyped() {
  const code = $("#joinCode").value.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (code.length < 3) return showHomeError("Enter the room code your friend shared.");
  enterRoom(code);
}
$("#joinCodeBtn").addEventListener("click", joinTyped);
$("#joinCode").addEventListener("keydown", event => { if (event.key === "Enter") joinTyped(); });
$("#displayName").addEventListener("keydown", event => {
  if (event.key === "Enter") (inviteCode ? enterRoom(inviteCode) : $("#createBtn").click());
});
window.addEventListener("popstate", () => location.reload());

/* ---------- Rendering ---------- */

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

function flash(text, ms = 6000) {
  const notice = $("#notice");
  notice.textContent = text;
  notice.hidden = false;
  flashing = true;
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => { flashing = false; render(); }, ms);
}

function render() {
  if ($("#roomView").hidden) return;
  maybeStartCloud();
  renderStatus();
  renderStage(state, els, { compact: true });

  const viewing = Boolean(state.screenStream);
  bindStream(els.screenVideo, state.screenStream);
  els.screenVideo.hidden = !viewing;
  wrap.dataset.hasContent = String(viewing || Boolean(player.source));

  $("#shareBtn").setAttribute("aria-pressed", String(state.screenSharing));
  $("#shareBtn").title = state.screenSharing ? "Stop sharing your screen" : "Share your screen";

  if (!flashing) {
    const notice = $("#notice");
    const text = state.screenSharing ? "You're sharing your screen"
      : state.partnerSharing && !viewing ? "Your partner is sharing their screen…"
      : "";
    notice.textContent = text;
    notice.hidden = !text;
  }
}

function renderSource(source) {
  const hint = $("#sourceHint");
  hint.replaceChildren();
  const sync = $("#syncBtn");
  wrap.dataset.hasContent = String(Boolean(source) || Boolean(state.screenStream));
  resetIdle();

  if (!source) {
    sync.title = "Start together (3-2-1)";
    return;
  }
  if ($("#sourceUrl").value !== source.url) $("#sourceUrl").value = source.url;
  rememberRecent(source.url);

  if (source.kind === "frame") {
    sync.title = "Start together: 3-2-1 countdown";
    hint.append("This site can't be synced automatically. Press play together after the 3-2-1 (the sync button). Blank? The site blocks embedding: ");
    const link = document.createElement("a");
    link.href = source.url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = "open it in a new tab";
    link.style.color = "var(--accent)";
    hint.append(link, " or share your screen instead (desktop).");
  } else {
    sync.title = "Sync everyone to me";
    hint.textContent = "Play, pause and skipping stay in sync for both of you.";
  }
}

/* ---------- Camera, microphone, devices ---------- */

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

$("#micBtn").addEventListener("click", () => session.toggleTrack("audio"));
$("#cameraBtn").addEventListener("click", () => session.toggleTrack("video"));
$("#micSelect").addEventListener("change", event => {
  if (event.target.value) void session.replaceMediaTrack("audio", event.target.value);
});
$("#cameraSelect").addEventListener("change", event => {
  if (event.target.value) void session.replaceMediaTrack("video", event.target.value);
});

$("#settingsBtn").addEventListener("click", () => {
  $("#settingsHome").value = homeUrl === DEFAULT_HOME ? "" : homeUrl;
  void renderDevices();
  $("#settings").showModal();
  resetIdle();
});
$("#settings").addEventListener("close", () => {
  resetIdle();
  const home = $("#settingsHome").value.trim();
  const homeSource = home ? detectSource(home) : null;
  const newHome = homeSource ? homeSource.url : DEFAULT_HOME;
  if (newHome !== homeUrl) {
    homeUrl = newHome;
    if (newHome === DEFAULT_HOME) localStorage.removeItem("telebeeHome");
    else safeSet(localStorage, "telebeeHome", newHome);
    renderRecent();
  }
  const server = checkedServer($("#settingsServer").value);
  if (server.url && server.url !== serverUrl) {
    serverUrl = server.url;
    safeSet(localStorage, "telebeeServerUrl", serverUrl);
    flash("New server address saved. It applies the next time you join.");
  }
});

/* ---------- Source, sync, share ---------- */

$("#sourceForm").addEventListener("submit", async event => {
  event.preventDefault();
  const value = $("#sourceUrl").value.trim();
  if (!value) return;
  await openSource(value);
});

$("#syncBtn").addEventListener("click", () => {
  const source = player.source;
  if (!source || source.kind === "frame") session.startCountdown();
  else void session.syncToMe();
});

$("#shareBtn").hidden = !navigator.mediaDevices?.getDisplayMedia;
$("#shareBtn").addEventListener("click", () => {
  if (state.screenSharing) session.stopScreenShare();
  else void session.startScreenShare();
});

let countdownTimer = null;
function runCountdown(name) {
  clearInterval(countdownTimer);
  const box = $("#countdown");
  let count = 3;
  const show = () => {
    box.replaceChildren();
    const number = document.createElement("div");
    number.className = "num";
    number.textContent = count > 0 ? String(count) : "Play!";
    const who = document.createElement("div");
    who.className = "who";
    who.textContent = `Start together · ${name}`;
    box.append(number, who);
    box.hidden = false;
  };
  show();
  countdownTimer = setInterval(() => {
    count -= 1;
    if (count >= 0) return show();
    clearInterval(countdownTimer);
    box.hidden = true;
  }, 1000);
}

/* ---------- Invite and leave ---------- */

$("#inviteBtn").addEventListener("click", async event => {
  const button = event.currentTarget;
  const link = `${location.origin}/r/${state.roomCode}`;
  try {
    if (navigator.share) await navigator.share({ title: "Watch with me on Telebee", url: link });
    else {
      await navigator.clipboard.writeText(link);
      button.textContent = "Link copied!";
    }
  } catch {}
  setTimeout(() => { button.textContent = "Invite"; }, 1600);
});

$("#leaveBtn").addEventListener("click", () => {
  session.leave();
  location.assign("/");
});

/* ---------- Chat ---------- */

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

function toggleChat(open = $("#chat").hidden) {
  $("#chat").hidden = !open;
  if (open) {
    setUnread(0);
    $("#messages").scrollTop = $("#messages").scrollHeight;
  }
  resetIdle();
}

$("#chatBtn").addEventListener("click", () => toggleChat());
$("#chatClose").addEventListener("click", () => toggleChat(false));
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

/* ---------- Session events ---------- */

session.on((type, data) => {
  if (type === "change") render();
  else if (type === "devices") void renderDevices();
  else if (type === "countdown") runCountdown(data.name);
  else if (type === "chat") {
    addChat(data.name, data.text, data.ts, false);
    if ($("#chat").hidden) setUnread(unread + 1);
  } else if (type === "system") {
    addSystem(data);
    if ($("#chat").hidden) flash(data);
  } else if (type === "error") {
    if ($("#roomView").hidden) showHomeError(data);
    else flash(data);
  } else if (type === "replaced") {
    flash("This room was opened in another tab.");
    setConn("idle", "Not connected");
  }
});

/* ---------- Full screen (the stage keeps your video and controls) ---------- */

let idleTimer = null;

function nativeFullscreenElement() {
  return document.fullscreenElement || document.webkitFullscreenElement || null;
}
const isFullscreen = () => nativeFullscreenElement() === wrap || wrap.classList.contains("pseudo");

// Controls stay visible while there is nothing to watch, while chat is open and
// while a dialog is open; otherwise they fade after a few seconds of no activity.
const IDLE_MS = 3500;
function shouldAutoHide() {
  return wrap.dataset.hasContent === "true" && $("#chat").hidden && !$("#settings").open;
}

function resetIdle() {
  wrap.classList.remove("idle");
  clearTimeout(idleTimer);
  if (shouldAutoHide()) idleTimer = setTimeout(() => wrap.classList.add("idle"), IDLE_MS);
}

function updateFullscreen() {
  const full = isFullscreen();
  $("#roomView").classList.toggle("fs", full);
  $("#fsBtn").title = full ? "Exit full screen" : "Full screen";
  $("#fsBtn").setAttribute("aria-label", full ? "Exit full screen" : "Full screen");
  resetIdle();
  clampBubble();
}

async function toggleFullscreen() {
  if (isFullscreen()) {
    wrap.classList.remove("pseudo");
    document.body.classList.remove("pseudo-fs");
    if (nativeFullscreenElement()) (document.exitFullscreen || document.webkitExitFullscreen).call(document);
  } else {
    const request = wrap.requestFullscreen || wrap.webkitRequestFullscreen;
    try {
      if (!request) throw new Error("unsupported");
      await request.call(wrap);
    } catch {
      // iPhone only allows full screen for a video itself, so fill the screen with CSS.
      wrap.classList.add("pseudo");
      document.body.classList.add("pseudo-fs");
    }
  }
  updateFullscreen();
}

$("#fsBtn").addEventListener("click", toggleFullscreen);
document.addEventListener("fullscreenchange", updateFullscreen);
document.addEventListener("webkitfullscreenchange", updateFullscreen);
for (const name of ["pointermove", "pointerdown", "touchstart", "keydown"]) {
  wrap.addEventListener(name, resetIdle, { passive: true });
}
for (const name of ["pointermove", "pointerdown", "touchstart"]) {
  $("#hot").addEventListener(name, resetIdle, { passive: true });
}

// Hide / show the top and bottom bars.
$("#barsBtn").addEventListener("click", () => {
  const immersive = $("#roomView").classList.toggle("immersive");
  $("#barsBtn").setAttribute("aria-pressed", String(immersive));
  const label = immersive ? "Show top and bottom bars" : "Hide top and bottom bars";
  $("#barsBtn").title = label;
  $("#barsBtn").setAttribute("aria-label", label);
  resetIdle();
});
document.addEventListener("keydown", event => {
  if (event.key === "Escape" && wrap.classList.contains("pseudo")) toggleFullscreen();
});

/* ---------- Draggable partner video ---------- */

const bubble = $("#bubble");

function clampBubble() {
  if (bubble.style.left === "") return;
  const area = wrap.getBoundingClientRect();
  const left = Math.min(Math.max(0, bubble.offsetLeft), Math.max(0, area.width - bubble.offsetWidth));
  const top = Math.min(Math.max(0, bubble.offsetTop), Math.max(0, area.height - bubble.offsetHeight));
  Object.assign(bubble.style, { left: `${left}px`, top: `${top}px` });
}

let drag = null;
bubble.addEventListener("pointerdown", event => {
  if (event.button > 0) return;
  const rect = bubble.getBoundingClientRect();
  drag = { dx: event.clientX - rect.left, dy: event.clientY - rect.top };
  bubble.setPointerCapture(event.pointerId);
  bubble.style.cursor = "grabbing";
});
bubble.addEventListener("pointermove", event => {
  if (!drag) return;
  const area = wrap.getBoundingClientRect();
  const left = Math.min(Math.max(0, event.clientX - drag.dx - area.left), Math.max(0, area.width - bubble.offsetWidth));
  const top = Math.min(Math.max(0, event.clientY - drag.dy - area.top), Math.max(0, area.height - bubble.offsetHeight));
  Object.assign(bubble.style, { left: `${left}px`, top: `${top}px`, right: "auto", bottom: "auto" });
});
const endDrag = () => { drag = null; bubble.style.cursor = ""; };
bubble.addEventListener("pointerup", endDrag);
bubble.addEventListener("pointercancel", endDrag);
window.addEventListener("resize", clampBubble);

navigator.mediaDevices?.addEventListener?.("devicechange", () => void renderDevices());
