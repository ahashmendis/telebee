import { createChromeAdapter } from "./sync.js";

/* ---------- The engine: a hidden page that keeps the room alive ---------- */

const ENGINE_URL = "engine.html";
let creatingEngine = null;

async function hasEngine() {
  const contexts = await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] });
  return contexts.length > 0;
}

async function ensureEngine() {
  if (await hasEngine()) return;
  creatingEngine ||= chrome.offscreen.createDocument({
    url: ENGINE_URL,
    reasons: ["USER_MEDIA", "WEB_RTC"],
    justification: "Keeps the video call, sound and playback sync running while the side panel is closed."
  }).finally(() => { creatingEngine = null; });
  await creatingEngine;
}

/* ---------- Tab access on behalf of the engine ---------- */

// Offscreen pages cannot use chrome.tabs, so the engine asks us.
const adapters = new Map();
function adapterFor(windowId) {
  const key = windowId || 0;
  if (!adapters.has(key)) adapters.set(key, createChromeAdapter(windowId || undefined));
  return adapters.get(key);
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === "telebee-ensure-engine") {
    ensureEngine().then(() => sendResponse(true), () => sendResponse(false));
    return true;
  }
  if (message?.type === "telebee-show-mini") {
    showMini({ toggle: false }).then(() => sendResponse(true), () => sendResponse(false));
    return true;
  }
  if (message?.target !== "telebee-bg") return;

  const adapter = adapterFor(message.windowId);
  const run = {
    getTab: () => adapter.getTab(),
    getPlayback: () => adapter.getPlayback(),
    setPlayback: () => adapter.setPlayback(message.payload),
    navigate: () => adapter.navigate(message.url)
  }[message.op];
  if (!run) return;
  run().then(
    value => sendResponse(value ?? null),
    () => sendResponse(null)
  );
  return true;
});

/* ---------- Mini window ---------- */

async function miniWindow() {
  const { miniWindowId } = await chrome.storage.session.get("miniWindowId");
  if (!miniWindowId) return null;
  try { return await chrome.windows.get(miniWindowId); } catch { return null; }
}

// Opens the mini window, or brings it forward. With toggle, a window that is
// already in front is closed instead (the keyboard shortcut).
async function showMini({ toggle }) {
  const existing = await miniWindow();
  if (existing) {
    if (toggle && existing.focused && existing.state !== "minimized") {
      await chrome.windows.remove(existing.id);
    } else {
      await chrome.windows.update(existing.id, { state: "normal", focused: true });
    }
    return;
  }
  const created = await chrome.windows.create({
    url: chrome.runtime.getURL("popout.html"),
    type: "popup",
    width: 360,
    height: 280,
    focused: true
  });
  await chrome.storage.session.set({ miniWindowId: created.id });
}

chrome.windows.onRemoved.addListener(async windowId => {
  const { miniWindowId } = await chrome.storage.session.get("miniWindowId");
  if (miniWindowId === windowId) await chrome.storage.session.remove("miniWindowId");
});

/* ---------- Keyboard shortcuts ---------- */

async function togglePanel() {
  const window = await chrome.windows.getLastFocused({ windowTypes: ["normal"] });
  if (!window?.id) return;
  const open = await chrome.runtime.getContexts({ contextTypes: ["SIDE_PANEL"], windowIds: [window.id] });
  if (open.length) {
    // The panel closes itself; the room keeps running in the engine.
    chrome.runtime.sendMessage({ type: "telebee-close-panel", windowId: window.id }).catch(() => {});
  } else {
    await ensureEngine();
    await chrome.sidePanel.open({ windowId: window.id });
  }
}

chrome.commands.onCommand.addListener(command => {
  if (command === "toggle-panel") void togglePanel();
  else if (command === "toggle-mini") void showMini({ toggle: true });
});
