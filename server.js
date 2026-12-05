import "dotenv/config";
import express from "express";
import { createServer } from "node:http";
import { WebSocketServer, WebSocket } from "ws";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { EXTENSION_FILES, makeZip, withServer } from "./scripts/extension.mjs";

const MAX_PEERS = Number(process.env.TELEBEE_MAX_PEERS || 2);
const MAX_PAYLOAD = 64 * 1024;
const PING_INTERVAL_MS = 30_000;
const EMPTY_ROOM_GRACE_MS = 60_000;

// Shared cloud browser (Hyperbeam). Off unless HYPERBEAM_API_KEY is set.
const HB_KEY = process.env.HYPERBEAM_API_KEY || "";
const HB_API = (process.env.HYPERBEAM_API_URL || "https://engine.hyperbeam.com/v0").replace(/\/$/, "");
const HB_MAX_SESSIONS = Number(process.env.HYPERBEAM_MAX_SESSIONS || 2);
const HB_START_URL = process.env.HYPERBEAM_START_URL || "https://koddo.to";
// Picture settings. More pixels, frames or "sharp" look better but need a faster connection.
const HB_WIDTH = Math.min(1920, Math.max(640, Number(process.env.HYPERBEAM_WIDTH || 1920)));
const HB_HEIGHT = Math.min(1080, Math.max(360, Number(process.env.HYPERBEAM_HEIGHT || 1080)));
const HB_FPS = Math.min(60, Math.max(24, Number(process.env.HYPERBEAM_FPS || 30)));
const HB_QUALITY = ["sharp", "smooth", "blocky"].includes(process.env.HYPERBEAM_QUALITY)
  ? process.env.HYPERBEAM_QUALITY
  : "smooth";
const HB_ABSOLUTE_SECONDS = 6 * 60 * 60; // safety net: no session outlives six hours
const HB_OFFLINE_SECONDS = 120; // everyone left: stop paying after two minutes

const app = express();
app.use(express.json({ limit: "2kb" }));
const server = createServer(app);
const wss = new WebSocketServer({ server, maxPayload: MAX_PAYLOAD });

// code -> { peers: Map<peerId, socket>, hostId, state: { url?, playback? }, cleanup, browser? }
const rooms = new Map();

app.get("/health", (_request, response) => {
  response.json({ ok: true, rooms: rooms.size });
});

function cleanRoomCode(value) {
  return String(value || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 12);
}

function liveBrowserCount() {
  let count = 0;
  for (const room of rooms.values()) if (room.browser) count += 1;
  return count;
}

async function startBrowser(code) {
  const response = await fetch(`${HB_API}/vm`, {
    method: "POST",
    headers: { Authorization: `Bearer ${HB_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      start_url: HB_START_URL,
      tag: `telebee-${code}`,
      region: process.env.HYPERBEAM_REGION || "AS",
      width: HB_WIDTH,
      height: HB_HEIGHT,
      fps: HB_FPS,
      quality: { mode: HB_QUALITY },
      timeout: { absolute: HB_ABSOLUTE_SECONDS, offline: HB_OFFLINE_SECONDS, warning: 60 }
    }),
    signal: AbortSignal.timeout(20_000)
  });
  if (!response.ok) throw new Error(`Hyperbeam answered ${response.status}`);
  const data = await response.json();
  if (!data.session_id || !isHttpUrl(data.embed_url)) throw new Error("Hyperbeam sent an unexpected answer");
  return { sessionId: data.session_id, embedUrl: data.embed_url };
}

function endBrowser(room) {
  const browser = room.browser;
  room.browser = null;
  if (browser?.sessionId) deleteSession(browser.sessionId);
}

function deleteSession(sessionId) {
  fetch(`${HB_API}/vm/${encodeURIComponent(sessionId)}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${HB_KEY}` },
    signal: AbortSignal.timeout(10_000)
  }).catch(() => {});
}

app.get("/api/browser", (_request, response) => {
  response.json({ enabled: Boolean(HB_KEY) });
});

// One shared browser per room. Only someone connected to the room can ask for it,
// and the API key and admin token never leave the server.
app.post("/api/browser", async (request, response) => {
  if (!HB_KEY) return response.status(404).json({ error: "The shared browser is not set up on this server." });
  const code = cleanRoomCode(request.body?.room);
  const peerId = typeof request.body?.peerId === "string" ? request.body.peerId : "";
  const room = rooms.get(code);
  if (!room || !room.peers.has(peerId)) {
    return response.status(403).json({ error: "Join the room first." });
  }
  try {
    if (!room.browser) {
      if (liveBrowserCount() >= HB_MAX_SESSIONS) {
        return response.status(429).json({ error: "Too many shared browsers are running. Try again in a few minutes." });
      }
      // Both people ask at once; only one session may be created.
      room.browser = { pending: startBrowser(code) };
      room.browser.pending.then(
        info => {
          if (room.browser) Object.assign(room.browser, info, { pending: null });
          else deleteSession(info.sessionId); // the room closed while it was starting
        },
        () => { room.browser = null; }
      );
    }
    const browser = room.browser;
    const info = browser.pending ? await browser.pending : browser;
    response.json({ embedUrl: info.embedUrl });
  } catch (error) {
    console.error("Shared browser failed:", error.message);
    response.status(502).json({ error: "Could not start the shared browser." });
  }
});

// The web app (built by `npm run build:web`). Serving it from here means one
// address gives you both the site and the signaling server.
const webDist = fileURLToPath(new URL("./web-dist", import.meta.url));

// The extension as a zip, already pointed at this server.
const extensionZips = new Map();
app.get("/telebee-extension.zip", (request, response) => {
  const dir = fileURLToPath(new URL("./web-dist/extension/", import.meta.url));
  if (!existsSync(dir)) return response.status(404).send("The extension is not packaged on this server.");
  const secure = request.secure || request.headers["x-forwarded-proto"] === "https";
  const serverUrl = `${secure ? "wss" : "ws"}://${request.headers.host}`;
  if (!extensionZips.has(serverUrl)) {
    const files = EXTENSION_FILES.map(name => ({ name, data: readFileSync(dir + name) }));
    extensionZips.set(serverUrl, makeZip(withServer(files, serverUrl)));
  }
  response
    .type("application/zip")
    .set("Content-Disposition", 'attachment; filename="telebee-extension.zip"')
    .send(extensionZips.get(serverUrl));
});

if (existsSync(webDist)) {
  app.use(express.static(webDist));
  app.get("/r/:code", (_request, response) => {
    response.sendFile("index.html", { root: webDist });
  });
}

function iceServers() {
  const servers = [{ urls: "stun:stun.l.google.com:19302" }];
  const urls = (process.env.TURN_URLS || "")
    .split(",")
    .map(item => item.trim())
    .filter(Boolean);
  if (urls.length && process.env.TURN_USERNAME && process.env.TURN_CREDENTIAL) {
    servers.push({
      urls,
      username: process.env.TURN_USERNAME,
      credential: process.env.TURN_CREDENTIAL
    });
  }
  return servers;
}

function send(socket, message) {
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
}

function broadcast(room, message, except = null) {
  for (const peer of room.peers.values()) {
    if (peer !== except) send(peer, message);
  }
}

function isHttpUrl(value) {
  if (typeof value !== "string" || value.length > 2048) return false;
  try {
    const { protocol } = new URL(value);
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

function cleanPlayback(state) {
  if (!state || typeof state !== "object" || state.found === false) return null;
  const time = Number(state.time);
  const rate = Number(state.rate);
  if (!Number.isFinite(time)) return null;
  return {
    found: true,
    paused: Boolean(state.paused),
    time: Math.max(0, time),
    rate: Number.isFinite(rate) ? Math.min(4, Math.max(0.25, rate)) : 1,
    kind: state.kind === "heartbeat" ? "heartbeat" : "event"
  };
}

function cleanName(value) {
  const name = String(value || "").replace(/\s+/g, " ").trim().slice(0, 24);
  return name || "Guest";
}

function pickHost(room, preferred = null) {
  if (preferred && room.peers.has(preferred)) return preferred;
  return room.peers.keys().next().value ?? null;
}

function scheduleCleanup(code, room) {
  clearTimeout(room.cleanup);
  room.cleanup = setTimeout(() => {
    if (room.peers.size === 0) {
      endBrowser(room);
      rooms.delete(code);
    }
  }, EMPTY_ROOM_GRACE_MS);
  room.cleanup.unref?.();
}

function handleJoin(socket, message) {
  if (socket.room) return;
  const code = String(message.room || "")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
    .slice(0, 12);
  const peerId = typeof message.peerId === "string" ? message.peerId.slice(0, 64) : "";
  if (!code || !peerId) return;

  let room = rooms.get(code);
  if (!room) {
    room = { peers: new Map(), hostId: null, state: {}, cleanup: null };
    rooms.set(code, room);
  }

  const previous = room.peers.get(peerId);
  if (!previous && room.peers.size >= MAX_PEERS) {
    send(socket, { type: "room-full" });
    socket.close(1000, "room-full");
    return;
  }

  // The same client reconnecting: retire its old socket without announcing a departure.
  if (previous) {
    previous.replaced = true;
    previous.room = null;
    room.peers.delete(peerId);
    send(previous, { type: "replaced" });
    previous.close(1000, "replaced");
  }

  clearTimeout(room.cleanup);
  socket.room = code;
  socket.peerId = peerId;
  socket.name = cleanName(message.name);

  const others = [...room.peers.values()].map(peer => ({ id: peer.peerId, name: peer.name }));
  room.peers.set(peerId, socket);
  room.hostId = pickHost(room, room.hostId);

  if (isHttpUrl(message.url) && !room.state.url) room.state.url = message.url;
  const playback = cleanPlayback(message.playback);
  if (playback && !room.state.playback) room.state.playback = playback;

  send(socket, {
    type: "room-joined",
    peerId,
    peers: others,
    hostId: room.hostId,
    state: room.state,
    iceServers: iceServers()
  });
  broadcast(room, { type: "peer-joined", peerId, name: socket.name }, socket);
}

function handleMessage(socket, message) {
  if (message.type === "join") return handleJoin(socket, message);

  const room = socket.room ? rooms.get(socket.room) : null;
  if (!room) return;
  const from = socket.peerId;

  switch (message.type) {
    case "signal": {
      const target = room.peers.get(message.to);
      if (target && message.signal && typeof message.signal === "object") {
        const channel = typeof message.channel === "string" ? message.channel.slice(0, 16) : undefined;
        send(target, { type: "signal", from, signal: message.signal, ...(channel && { channel }) });
      }
      break;
    }
    case "chat": {
      const text = String(message.text || "").trim().slice(0, 2000);
      if (!text) break;
      broadcast(room, { type: "chat", from, name: socket.name, text, ts: Date.now() }, socket);
      break;
    }
    case "playback": {
      const state = cleanPlayback(message.state);
      if (!state) break;
      room.state.playback = state;
      broadcast(room, { type: "playback", from, state }, socket);
      break;
    }
    case "navigate": {
      if (!isHttpUrl(message.url)) break;
      room.state.url = message.url;
      room.state.playback = null;
      broadcast(room, { type: "navigate", from, url: message.url }, socket);
      break;
    }
    case "media-state": {
      broadcast(room, {
        type: "media-state",
        from,
        mic: Boolean(message.mic),
        camera: Boolean(message.camera)
      }, socket);
      break;
    }
    case "countdown":
    case "screen-start":
    case "screen-stop":
      broadcast(room, { type: message.type, from }, socket);
      break;
    case "take-control": {
      room.hostId = from;
      broadcast(room, { type: "host-changed", hostId: from });
      break;
    }
    default:
      break;
  }
}

wss.on("connection", (socket) => {
  socket.room = null;
  socket.peerId = null;
  socket.isAlive = true;
  socket.on("pong", () => { socket.isAlive = true; });

  socket.on("message", (raw) => {
    let message;
    try {
      message = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (message && typeof message === "object") handleMessage(socket, message);
  });

  socket.on("close", () => {
    if (socket.replaced || !socket.room) return;
    const code = socket.room;
    const room = rooms.get(code);
    if (!room || room.peers.get(socket.peerId) !== socket) return;

    room.peers.delete(socket.peerId);
    if (room.hostId === socket.peerId) room.hostId = pickHost(room);
    broadcast(room, { type: "peer-left", peerId: socket.peerId, hostId: room.hostId });
    if (room.peers.size === 0) scheduleCleanup(code, room);
  });

  socket.on("error", () => {});
});

const pingTimer = setInterval(() => {
  for (const socket of wss.clients) {
    if (!socket.isAlive) {
      socket.terminate();
      continue;
    }
    socket.isAlive = false;
    socket.ping();
  }
}, PING_INTERVAL_MS);
pingTimer.unref();

const port = Number(process.env.PORT || 3001);
server.listen(port, "0.0.0.0", () => {
  console.log(`Telebee signaling server listening on 0.0.0.0:${port}`);
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    clearInterval(pingTimer);
    for (const socket of wss.clients) socket.close(1001, "server-shutdown");
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  });
}
