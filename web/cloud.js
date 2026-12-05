// The shared cloud browser: one real browser runs on a server (Hyperbeam) and
// both people see and control it, so play, pause and seeking are in sync because
// there is only one player. The server hands out the session address; the
// Hyperbeam API key never reaches this page.

const SDK_URL = "https://unpkg.com/@hyperbeam/web@0.0.39/dist/index.js";

const apiBase = serverUrl => serverUrl.replace(/^ws/i, "http").replace(/\/$/, "");

export async function cloudEnabled(serverUrl) {
  try {
    const response = await fetch(`${apiBase(serverUrl)}/api/browser`, { signal: AbortSignal.timeout(8000) });
    return response.ok && Boolean((await response.json()).enabled);
  } catch {
    return false;
  }
}

async function requestSession(serverUrl, room, peerId) {
  const response = await fetch(`${apiBase(serverUrl)}/api/browser`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ room, peerId }),
    signal: AbortSignal.timeout(30_000)
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || "Could not start the shared browser.");
  return data.embedUrl;
}

export async function startCloudBrowser({ host, serverUrl, room, peerId, onDisconnect }) {
  const embedUrl = await requestSession(serverUrl, room, peerId);
  const { default: Hyperbeam } = await import(SDK_URL);
  const client = await Hyperbeam(host, embedUrl, {
    delegateKeyboard: false, // typing in chat must never be sent to the movie site
    onDisconnect: event => onDisconnect?.(event?.type)
  });
  return {
    destroy() {
      try { client.destroy(); } catch {}
      host.replaceChildren();
    }
  };
}
