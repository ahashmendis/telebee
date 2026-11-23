// Link between the Telebee panel when it runs inside a web page (iPad / any
// browser without a side panel) and the content script in that page.
//
// The content script hands over a private MessagePort, so nothing is ever
// posted to the page's own window where page scripts could read it.

const HELLO_INTERVAL_MS = 400;
const HELLO_ATTEMPTS = 25;
const CALL_TIMEOUT_MS = 4000;

export function createBridge() {
  let port = null;
  let nextId = 1;
  const pending = new Map();
  const eventHandlers = new Set();
  let resolveReady;
  const ready = new Promise(resolve => { resolveReady = resolve; });

  function onMessage(event) {
    const data = event.data || {};
    if (data.id && pending.has(data.id)) {
      const { resolve, reject, timer } = pending.get(data.id);
      pending.delete(data.id);
      clearTimeout(timer);
      if (data.ok) resolve(data.data);
      else reject(new Error(data.error || "bridge error"));
    } else if (data.event) {
      for (const handler of eventHandlers) handler(data);
    }
  }

  window.addEventListener("message", event => {
    if (port || event.source !== window.parent || event.data?.telebee !== "port") return;
    port = event.ports[0];
    port.onmessage = onMessage;
    resolveReady();
  });

  // Announce ourselves until the content script answers with the port.
  let attempts = 0;
  const hello = setInterval(() => {
    if (port || ++attempts > HELLO_ATTEMPTS) return clearInterval(hello);
    window.parent.postMessage({ telebee: "hello" }, "*");
  }, HELLO_INTERVAL_MS);
  window.parent.postMessage({ telebee: "hello" }, "*");

  async function call(op, payload = {}) {
    await Promise.race([ready, new Promise((_, reject) => setTimeout(() => reject(new Error("bridge not connected")), CALL_TIMEOUT_MS))]);
    return new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`bridge timeout: ${op}`));
      }, CALL_TIMEOUT_MS);
      pending.set(id, { resolve, reject, timer });
      port.postMessage({ id, op, ...payload });
    });
  }

  return {
    call,
    onEvent(handler) {
      eventHandlers.add(handler);
      return () => eventHandlers.delete(handler);
    }
  };
}

// Same interface as the chrome.tabs adapter in sync.js.
export function createBridgeAdapter(bridge) {
  return {
    async getTab() {
      try { return await bridge.call("tab"); } catch { return undefined; }
    },
    async getPlayback() {
      try { return (await bridge.call("get-playback")) || { found: false }; } catch { return { found: false }; }
    },
    async setPlayback(payload) {
      try { await bridge.call("set-playback", { payload }); } catch {}
    },
    async navigate(url) {
      // The page unloads right after this; the panel is re-created and resumes.
      try { await bridge.call("navigate", { url }); } catch {}
    },
    subscribe({ onState, onError }) {
      return bridge.onEvent(data => {
        if (data.event === "state") onState(data.state);
        else if (data.event === "error") onError(data.error);
      });
    }
  };
}
