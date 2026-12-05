// Playback and page synchronization. The browser-specific parts (reading the
// tab, controlling its video, navigating) live in an "adapter":
//   getTab()            -> { id?, url } | undefined
//   getPlayback()       -> playback state
//   setPlayback(payload)
//   navigate(url)       -> resolves once the page has loaded (or is unloading)
//   subscribe({ onState, onError }) -> unsubscribe
// createChromeAdapter() drives a tab with chrome.tabs (desktop side panel and
// pop-out); createBridgeAdapter() in bridge.js drives the page the panel is
// embedded in (iPad).

const URL_POLL_MS = 1500;
const STATUS_POLL_MS = 2000;

function isHttpUrl(value) {
  try {
    const { protocol } = new URL(value);
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export function createChromeAdapter(windowId) {
  async function getTab() {
    // The pop-out lives in its own window, so target the browser window that
    // holds the video rather than "the current window".
    try {
      const [tab] = await chrome.tabs.query(
        windowId ? { active: true, windowId } : { active: true, currentWindow: true }
      );
      return tab;
    } catch {
      return undefined;
    }
  }

  function waitForTabLoad(tabId, timeout = 8000) {
    return new Promise(resolve => {
      const finish = () => {
        chrome.tabs.onUpdated.removeListener(listener);
        clearTimeout(timer);
        resolve();
      };
      const listener = (id, info) => {
        if (id === tabId && info.status === "complete") finish();
      };
      const timer = setTimeout(finish, timeout);
      chrome.tabs.onUpdated.addListener(listener);
    });
  }

  return {
    getTab,
    async getPlayback() {
      const tab = await getTab();
      if (!tab?.id) return { found: false };
      try {
        return (await chrome.tabs.sendMessage(tab.id, { type: "GET_PLAYBACK" })) || { found: false };
      } catch {
        return { found: false };
      }
    },
    async setPlayback(payload) {
      const tab = await getTab();
      if (!tab?.id) return;
      for (let attempt = 0; attempt < 4; attempt += 1) {
        try {
          await chrome.tabs.sendMessage(tab.id, { type: "SET_PLAYBACK", ...payload });
          return;
        } catch {}
        await sleep(500);
      }
    },
    async navigate(url) {
      const tab = await getTab();
      if (!tab?.id) return;
      await chrome.tabs.update(tab.id, { url });
      await waitForTabLoad(tab.id);
      await sleep(800);
    },
    subscribe({ onState, onError }) {
      const listener = (message, sender) => {
        // Ignore videos in background tabs or other windows.
        if (sender?.tab && (!sender.tab.active || (windowId && sender.tab.windowId !== windowId))) return;
        if (message.type === "PLAYBACK_STATE") onState(message.state);
        else if (message.type === "PLAYBACK_ERROR") onError(message.error);
      };
      chrome.runtime.onMessage.addListener(listener);
      return () => chrome.runtime.onMessage.removeListener(listener);
    }
  };
}

export function createSync({ send, isHost, onStatus, adapter }) {
  let applying = false;
  let applyTimer = null;
  let navigating = false;
  let lastSharedUrl = "";
  let urlTimer = null;
  let statusTimer = null;
  let running = false;

  const getActiveTab = () => adapter.getTab();
  const getPlayback = () => adapter.getPlayback();

  // Open the shared page in the active tab. Afterwards remember the URL the tab
  // actually ended up on (after redirects) so we don't echo it back as a "new" page.
  async function openUrl(url) {
    if (!isHttpUrl(url)) return;
    // No tab (or nothing loaded yet) also means "go there"; adapters that can't
    // navigate simply do nothing.
    const tab = await adapter.getTab();
    if (tab?.url !== url) {
      navigating = true;
      try {
        await adapter.navigate(url);
      } finally {
        navigating = false;
      }
    }
    const fresh = await adapter.getTab();
    lastSharedUrl = fresh?.url || url;
  }

  async function applyRemote(playback, kind = "event") {
    if (!playback || playback.found === false) return;
    clearTimeout(applyTimer);
    applying = true;
    await adapter.setPlayback({
      action: playback.paused ? "pause" : "play",
      time: playback.time,
      rate: playback.rate,
      kind
    });
    applyTimer = setTimeout(() => { applying = false; }, 1200);
  }

  async function applyRoomState(state) {
    if (!state) return;
    if (state.url) await openUrl(state.url);
    if (state.playback) await applyRemote(state.playback, "event");
  }

  // Called with a playback state from the page's video.
  function handleLocalPlayback(state) {
    if (applying || !state?.found) return;
    // Only the host sends periodic corrections; either side can send user actions.
    if (state.kind === "heartbeat" && !isHost()) return;
    send({ type: "playback", state });
  }

  // Share this tab's page and position with the room.
  async function pushNow() {
    const [tab, playback] = await Promise.all([adapter.getTab(), adapter.getPlayback()]);
    if (tab?.url && isHttpUrl(tab.url)) {
      lastSharedUrl = tab.url;
      send({ type: "navigate", url: tab.url });
    }
    if (playback.found) send({ type: "playback", state: { ...playback, kind: "event" } });
    return playback;
  }

  async function pollUrl() {
    if (navigating) return;
    const tab = await adapter.getTab();
    if (!tab?.url || !isHttpUrl(tab.url) || tab.url === lastSharedUrl) return;
    lastSharedUrl = tab.url;
    send({ type: "navigate", url: tab.url });
  }

  async function pollStatus() {
    onStatus(await adapter.getPlayback());
  }

  async function start() {
    stop();
    running = true;
    // The page we are on when joining is the baseline; the join message already
    // carries it, so don't announce it again as a change.
    const tab = await adapter.getTab();
    if (!running) return; // left the room while we were asking
    if (tab?.url && !navigating) lastSharedUrl = tab.url;
    urlTimer = setInterval(() => void pollUrl(), URL_POLL_MS);
    statusTimer = setInterval(() => void pollStatus(), STATUS_POLL_MS);
    void pollStatus();
  }

  function stop() {
    running = false;
    clearInterval(urlTimer);
    clearInterval(statusTimer);
    urlTimer = null;
    statusTimer = null;
  }

  return {
    getActiveTab,
    getPlayback,
    openUrl,
    applyRemote,
    applyRoomState,
    handleLocalPlayback,
    pushNow,
    start,
    subscribe: handlers => adapter.subscribe(handlers),
    stop
  };
}
