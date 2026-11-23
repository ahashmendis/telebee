// Floating Telebee panel for browsers without a side panel (Orion on iPad).
// Runs in the top frame only and embeds the same UI as the desktop side panel
// (sidepanel.html?mode=overlay) in an iframe, with a drag handle, a mini-player
// mode and a launcher bubble. The iframe talks to this script over a private
// MessagePort (see bridge.js).

(() => {
  if (window.top !== window) return;
  const local = globalThis.telebeeLocal;
  if (!local || !document.documentElement) return;

  const PANEL_URL = chrome.runtime.getURL("sidepanel.html?mode=overlay");
  const PANEL_ORIGIN = new URL(PANEL_URL).origin;
  const RESUME_KEY = "telebeeResume";
  const RESUME_MAX_AGE_MS = 30_000;
  const looksLikeIpad = /Macintosh|iPad/.test(navigator.userAgent) && navigator.maxTouchPoints > 1;

  let host = null;
  let frameEl = null;
  let bubbleEl = null;
  let iframe = null;
  let port = null;
  let mode = "hidden"; // hidden | mini | full
  let lastVisible = "full";

  const STYLE = `
    :host { all: initial; }
    * { box-sizing: border-box; }
    .bubble {
      position: fixed; right: 14px; bottom: 14px; z-index: 2147483647;
      width: 48px; height: 48px; border: 0; border-radius: 50%;
      background: #facc15; color: #1a1500; font: 800 22px/48px system-ui, sans-serif;
      text-align: center; box-shadow: 0 4px 16px #0008; cursor: pointer;
    }
    .bubble[hidden], .frame[hidden] { display: none; }
    .frame {
      position: fixed; right: 12px; bottom: 12px; z-index: 2147483647;
      display: flex; flex-direction: column; overflow: hidden;
      border: 1px solid #243155; border-radius: 14px; background: #0a0e1a;
      box-shadow: 0 8px 32px #000a;
    }
    .frame[data-mode="full"] { width: min(360px, 94vw); height: min(680px, 88vh); }
    .frame[data-mode="mini"] { width: min(288px, 80vw); height: calc(min(288px, 80vw) * 9 / 16 + 24px); }
    .frame[data-mode="hidden"] { visibility: hidden; pointer-events: none; width: min(360px, 94vw); height: min(680px, 88vh); }
    .handle {
      flex: none; height: 24px; display: flex; align-items: center; justify-content: space-between;
      padding: 0 8px; background: #111a2f; color: #8b98b5;
      font: 700 11px system-ui, sans-serif; letter-spacing: .04em;
      cursor: grab; touch-action: none; user-select: none; -webkit-user-select: none;
    }
    .handle button {
      border: 0; background: transparent; color: inherit; font: 700 16px/1 system-ui, sans-serif;
      padding: 0 6px; cursor: pointer;
    }
    iframe { flex: 1; min-height: 0; width: 100%; border: 0; background: #0a0e1a; }
  `;

  function build() {
    if (host) return;
    host = document.createElement("div");
    host.id = "telebee-overlay-host";
    const root = host.attachShadow({ mode: "closed" });

    const style = document.createElement("style");
    style.textContent = STYLE;

    bubbleEl = document.createElement("button");
    bubbleEl.className = "bubble";
    bubbleEl.type = "button";
    bubbleEl.textContent = "T";
    bubbleEl.setAttribute("aria-label", "Open Telebee");
    bubbleEl.addEventListener("click", () => setMode(lastVisible));

    frameEl = document.createElement("div");
    frameEl.className = "frame";
    frameEl.dataset.mode = "hidden";
    const handle = document.createElement("div");
    handle.className = "handle";
    handle.innerHTML = "<span>TELEBEE</span>";
    const hideBtn = document.createElement("button");
    hideBtn.type = "button";
    hideBtn.textContent = "–";
    hideBtn.setAttribute("aria-label", "Hide Telebee");
    hideBtn.addEventListener("click", () => setMode("hidden"));
    handle.append(hideBtn);
    frameEl.append(handle);
    enableDrag(handle);

    root.append(style, frameEl, bubbleEl);
    document.documentElement.append(host);
  }

  function enableDrag(handle) {
    let drag = null;
    handle.addEventListener("pointerdown", event => {
      if (event.target.closest("button")) return;
      const rect = frameEl.getBoundingClientRect();
      drag = { dx: event.clientX - rect.left, dy: event.clientY - rect.top };
      handle.setPointerCapture(event.pointerId);
    });
    handle.addEventListener("pointermove", event => {
      if (!drag) return;
      place(event.clientX - drag.dx, event.clientY - drag.dy);
    });
    const end = () => { drag = null; };
    handle.addEventListener("pointerup", end);
    handle.addEventListener("pointercancel", end);
  }

  function place(left, top) {
    const rect = frameEl.getBoundingClientRect();
    const x = Math.min(Math.max(0, left), Math.max(0, window.innerWidth - rect.width));
    const y = Math.min(Math.max(0, top), Math.max(0, window.innerHeight - rect.height));
    Object.assign(frameEl.style, { left: `${x}px`, top: `${y}px`, right: "auto", bottom: "auto" });
  }

  function keepOnScreen() {
    if (!frameEl || frameEl.style.left === "") return;
    const rect = frameEl.getBoundingClientRect();
    place(rect.left, rect.top);
  }

  function ensureIframe() {
    if (iframe) return;
    iframe = document.createElement("iframe");
    iframe.allow = "camera *; microphone *; autoplay *; clipboard-write *; fullscreen *";
    iframe.src = PANEL_URL;
    frameEl.append(iframe);
  }

  function setMode(next) {
    build();
    mode = next;
    if (next !== "hidden") lastVisible = next;
    frameEl.dataset.mode = next;
    bubbleEl.hidden = next !== "hidden";
    if (next !== "hidden") ensureIframe();
    requestAnimationFrame(keepOnScreen);
  }

  /* ---------- Bridge to the embedded panel ---------- */

  async function handleRequest(message) {
    switch (message.op) {
      case "tab":
        return { url: location.href };
      case "get-playback":
        return await local.getPlayback();
      case "set-playback":
        local.setPlayback(message.payload);
        return { ok: true };
      case "navigate":
        if (/^https?:\/\//i.test(message.url || "")) setTimeout(() => location.assign(message.url), 50);
        return { ok: true };
      case "layout":
        if (["mini", "full", "hidden"].includes(message.mode)) setMode(message.mode);
        return { ok: true };
      case "resume-get":
        return (await chrome.storage.local.get(RESUME_KEY))[RESUME_KEY] || null;
      case "resume-set":
        await chrome.storage.local.set({ [RESUME_KEY]: message.value });
        return { ok: true };
      case "resume-clear":
        await chrome.storage.local.remove(RESUME_KEY);
        return { ok: true };
      default:
        throw new Error(`unknown op ${message.op}`);
    }
  }

  window.addEventListener("message", event => {
    if (!iframe || event.source !== iframe.contentWindow || event.data?.telebee !== "hello") return;
    const channel = new MessageChannel();
    port = channel.port1;
    port.onmessage = async ({ data }) => {
      try {
        port.postMessage({ id: data.id, ok: true, data: await handleRequest(data) });
      } catch (error) {
        port.postMessage({ id: data.id, ok: false, error: error.message });
      }
    };
    iframe.contentWindow.postMessage({ telebee: "port" }, PANEL_ORIGIN, [channel.port2]);
  });

  local.onEvent = state => port?.postMessage({ event: "state", state });
  local.onError = error => port?.postMessage({ event: "error", error });

  /* ---------- Entry points ---------- */

  chrome.runtime.onMessage.addListener(message => {
    if (message.type === "TOGGLE_OVERLAY") setMode(mode === "hidden" ? lastVisible : "hidden");
  });

  (async () => {
    // Coming back after a page load in a call: reopen straight away.
    try {
      const record = (await chrome.storage.local.get(RESUME_KEY))[RESUME_KEY];
      if (record && Date.now() - record.at < RESUME_MAX_AGE_MS) {
        lastVisible = record.layout === "mini" ? "mini" : "full";
        setMode(lastVisible);
        return;
      }
    } catch {}
    if (looksLikeIpad) setMode("hidden"); // just the launcher bubble
  })();
})();
