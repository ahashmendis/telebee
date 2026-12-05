import { createSession } from "./session.js";
import { createChromeAdapter } from "./sync.js";
import { stageEls, renderStage } from "./stage.js";

// The popout keeps the video in this shape. 16:9 by default; change both numbers
// to use another ratio.
const ASPECT = 16 / 9;
const START_WIDTH = 320; // width of the video area, in CSS pixels
const MIN_WIDTH = 240;
const SCREEN_MARGIN = 16;

const stage = document.querySelector("#stage");
const els = stageEls();
const notice = document.querySelector("#notice");
const pinBtn = document.querySelector("#pinBtn");

let pipWindow = null;

function showNotice(text) {
  notice.textContent = text;
  notice.hidden = false;
}

/* ---------- Window size: small and always 16:9 ---------- */

async function fitWindow(windowId, { first = false } = {}) {
  const frameWidth = window.outerWidth - window.innerWidth;
  const frameHeight = window.outerHeight - window.innerHeight;
  const width = first ? START_WIDTH : Math.max(MIN_WIDTH, window.innerWidth);
  const height = Math.round(width / ASPECT);
  const update = { width: width + frameWidth, height: height + frameHeight };
  if (first) {
    // Start in the bottom-right corner of the screen.
    update.left = (screen.availLeft ?? 0) + screen.availWidth - update.width - SCREEN_MARGIN;
    update.top = (screen.availTop ?? 0) + screen.availHeight - update.height - SCREEN_MARGIN;
  }
  try { await chrome.windows.update(windowId, update); } catch {}
}

function keepAspect(windowId) {
  let timer = null;
  window.addEventListener("resize", () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      const wanted = Math.round(window.innerWidth / ASPECT);
      if (Math.abs(window.innerHeight - wanted) > 1) void fitWindow(windowId);
    }, 150);
  });
}

/* ---------- Always-on-top (Document Picture-in-Picture) ---------- */

async function togglePip() {
  if (pipWindow) {
    pipWindow.close();
    return;
  }
  try {
    pipWindow = await window.documentPictureInPicture.requestWindow({
      width: START_WIDTH,
      height: Math.round(START_WIDTH / ASPECT)
    });
  } catch {
    showNotice("Your browser would not open an always-on-top window. Click anywhere to continue.");
    notice.addEventListener("click", () => { notice.hidden = true; }, { once: true });
    return;
  }

  const link = pipWindow.document.createElement("link");
  link.rel = "stylesheet";
  link.href = chrome.runtime.getURL("popout.css");
  pipWindow.document.head.append(link);
  pipWindow.document.body.classList.add("pip");
  pipWindow.document.body.append(stage);
  document.body.dataset.pip = "on";
  pinBtn.setAttribute("aria-pressed", "true");

  pipWindow.addEventListener("pagehide", () => {
    document.body.append(stage);
    delete document.body.dataset.pip;
    pinBtn.setAttribute("aria-pressed", "false");
    pipWindow = null;
  });
}

/* ---------- Main ---------- */

async function main() {
  const { popout } = await chrome.storage.session.get("popout");
  if (!popout) {
    showNotice("No active room. Open the Telebee side panel to start one.");
    return;
  }

  const win = await chrome.windows.getCurrent();
  await chrome.storage.session.set({ popout: { ...popout, popoutWindowId: win.id, redock: false } });
  await fitWindow(win.id, { first: true });
  keepAspect(win.id);

  const session = createSession({
    peerId: popout.peerId,
    adapter: createChromeAdapter(popout.windowId)
  });
  const render = () => renderStage(session.state, els, { compact: true });

  // Tell the side panel we are in the room, so it can let go and close.
  let announced = false;
  async function announceReady() {
    if (announced || !session.state.joined) return;
    announced = true;
    const current = (await chrome.storage.session.get("popout")).popout;
    if (current) await chrome.storage.session.set({ popout: { ...current, ready: true } });
    try { await chrome.windows.update(win.id, { focused: true, drawAttention: true }); } catch {}
  }

  session.on((type, data) => {
    if (type === "change") {
      render();
      void announceReady();
    }
    if (type === "error") showNotice(data);
    if (type === "replaced") window.close();
  });

  els.micBtn.addEventListener("click", () => session.toggleTrack("audio"));
  els.cameraBtn.addEventListener("click", () => session.toggleTrack("video"));

  if ("documentPictureInPicture" in window) {
    pinBtn.hidden = false;
    pinBtn.addEventListener("click", togglePip);
  }

  document.querySelector("#dockBtn").addEventListener("click", async () => {
    const current = (await chrome.storage.session.get("popout")).popout || popout;
    await chrome.storage.session.set({ popout: { ...current, redock: true } });
    try {
      // Opening the side panel needs this click as its user gesture.
      await chrome.sidePanel.open({ windowId: popout.windowId });
    } catch {
      showNotice("Click the Telebee toolbar icon to bring the side panel back.");
      return;
    }
    session.leave();
    window.close();
  });

  window.addEventListener("pagehide", () => {
    pipWindow?.close();
    session.leave();
  });

  render();
  session.join({
    roomCode: popout.roomCode,
    serverUrl: popout.serverUrl,
    name: popout.name
  });
}

main();
