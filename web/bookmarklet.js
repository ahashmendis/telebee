// Telebee bookmarklet: runs inside a page you opened yourself (for example koddo.to)
// and keeps that page's <video> in sync with your partner's, through the same
// Telebee server. It does not do the video call; keep Telebee open in another
// tab or window for that.
//
// Limits: it can only reach a <video> that sits in the page itself. A player
// inside a frame from another site cannot be touched by any script.
(() => {
  if (window.__telebeeBookmarklet) return window.__telebeeBookmarklet.show();

  const script = document.currentScript;
  const origin = script ? new URL(script.src).origin : "";
  const wsUrl = origin.replace(/^http/, "ws");
  const peerId = crypto.randomUUID();
  const IGNORE_MS = 1500;
  const HEARTBEAT_MS = 5000;

  let socket = null;
  let room = "";
  let hostId = null;
  let video = null;
  let ignoreUntil = 0;
  let eventTimer = null;
  let lastUrl = location.href;
  let retry = 0;
  let wanted = false;
  let pendingUrl = "";

  /* ---------- Panel ---------- */

  const host = document.createElement("div");
  host.style.cssText = "all:initial;position:fixed;z-index:2147483647;right:12px;bottom:12px;";
  const root = host.attachShadow({ mode: "open" });
  root.innerHTML = `
    <style>
      *{box-sizing:border-box;font:13px/1.4 system-ui,sans-serif}
      .box{width:250px;padding:10px;border-radius:12px;background:#0f1630;color:#f1f5f9;border:1px solid #243155;box-shadow:0 8px 30px #0008}
      .row{display:flex;gap:6px;margin-top:6px}
      input{flex:1;min-width:0;padding:7px 8px;border-radius:8px;border:1px solid #243155;background:#0a0e1a;color:#fff;text-transform:uppercase}
      button{padding:7px 10px;border-radius:8px;border:0;background:#facc15;color:#111;font-weight:700;cursor:pointer}
      button.ghost{background:#243155;color:#f1f5f9}
      .top{display:flex;justify-content:space-between;align-items:center;font-weight:700}
      .st{margin-top:6px;color:#9fb0d0}
      a{color:#facc15}
    </style>
    <div class="box">
      <div class="top"><span>Telebee sync</span><button class="ghost" id="min" title="Hide">–</button></div>
      <div class="row"><input id="code" maxlength="11" placeholder="ROOM CODE" autocomplete="off"><button id="go">Join</button></div>
      <div class="st" id="st">Enter the same room code as on the Telebee site.</div>
      <div class="row" id="goRow" hidden><button id="goBtn">Go to partner's page</button></div>
    </div>`;
  document.documentElement.append(host);
  const $ = id => root.getElementById(id);
  $("code").value = (localStorage.getItem("telebeeBmRoom") || "").toUpperCase();

  const status = text => { $("st").textContent = text; };

  $("min").onclick = () => { host.style.display = "none"; };
  $("go").onclick = () => (wanted ? leave() : join($("code").value));
  $("code").onkeydown = event => { if (event.key === "Enter") $("go").click(); };
  $("goBtn").onclick = () => { if (pendingUrl) location.href = pendingUrl; };

  /* ---------- Video ---------- */

  function findVideo() {
    const list = [...document.querySelectorAll("video")].filter(v => {
      const r = v.getBoundingClientRect();
      return r.width > 1 && r.height > 1;
    });
    const found = list.find(v => v.readyState >= 2 && v.duration > 0) || list[0] || null;
    if (found !== video) {
      video = found;
      if (video) {
        for (const name of ["play", "pause", "seeked", "ratechange"]) {
          video.addEventListener(name, onUserEvent, { passive: true });
        }
        status(wanted ? "Synced with your partner." : status.last);
      }
    }
    return video;
  }

  function snapshot(kind) {
    const v = findVideo();
    if (!v) return null;
    return { found: true, paused: v.paused, time: v.currentTime, rate: v.playbackRate, kind };
  }

  function onUserEvent() {
    if (Date.now() < ignoreUntil) return;
    clearTimeout(eventTimer);
    eventTimer = setTimeout(() => {
      const state = snapshot("event");
      if (!state) return;
      send({ type: "take-control" });
      hostId = peerId;
      send({ type: "playback", state });
    }, 150);
  }

  function apply(state) {
    const v = findVideo();
    if (!v || !state || state.found === false) return;
    ignoreUntil = Date.now() + IGNORE_MS;
    const threshold = state.kind === "heartbeat" ? 2.5 : state.paused ? 0.3 : 0.6;
    if (Number.isFinite(state.time) && Math.abs(v.currentTime - state.time) > threshold) {
      v.currentTime = Math.max(0, state.time);
    }
    if (Number.isFinite(state.rate) && v.playbackRate !== state.rate) v.playbackRate = state.rate;
    if (!state.paused && v.paused) {
      v.play().catch(() => status("Press play once: the browser blocked automatic start."));
    } else if (state.paused && !v.paused) {
      v.pause();
    }
  }

  /* ---------- Connection ---------- */

  function send(message) {
    if (socket?.readyState === 1) socket.send(JSON.stringify(message));
  }

  function join(raw) {
    const code = String(raw || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 11);
    if (code.length < 3) return status("Enter the room code first.");
    localStorage.setItem("telebeeBmRoom", code);
    // A separate room from the call itself, so it never uses up a seat there.
    room = `${code}S`;
    wanted = true;
    retry = 0;
    $("go").textContent = "Leave";
    connect();
  }

  function leave() {
    wanted = false;
    socket?.close();
    $("go").textContent = "Join";
    status("Left.");
  }

  function connect() {
    status("Connecting…");
    socket = new WebSocket(wsUrl);
    const mine = socket;
    mine.onopen = () => {
      retry = 0;
      send({ type: "join", room, peerId, name: "Browser", url: location.href, playback: snapshot("event") || undefined });
    };
    mine.onmessage = event => {
      let message;
      try { message = JSON.parse(event.data); } catch { return; }
      handle(message);
    };
    mine.onclose = () => {
      if (!wanted || mine !== socket) return;
      status("Reconnecting…");
      setTimeout(connect, Math.min(10000, 1000 * 2 ** retry++));
    };
  }

  function handle(message) {
    switch (message.type) {
      case "room-joined":
        hostId = message.hostId;
        status(message.peers.length ? "Synced with your partner." : "Waiting for your partner…");
        if (message.state?.url) offerNavigation(message.state.url);
        if (message.state?.playback) apply(message.state.playback);
        break;
      case "peer-joined":
        status("Partner connected.");
        break;
      case "peer-left":
        hostId = message.hostId;
        status("Partner left.");
        break;
      case "host-changed":
        hostId = message.hostId;
        break;
      case "playback":
        apply({ ...message.state, kind: message.state?.kind });
        break;
      case "navigate":
        offerNavigation(message.url);
        break;
      case "room-full":
        wanted = false;
        $("go").textContent = "Join";
        status("That room already has two people.");
        break;
      case "replaced":
        wanted = false;
        $("go").textContent = "Join";
        status("Opened in another tab.");
        break;
      default:
    }
  }

  function offerNavigation(url) {
    if (!url || url === location.href) { $("goRow").hidden = true; return; }
    pendingUrl = url;
    $("goRow").hidden = false;
    status("Your partner is on another page.");
  }

  // Tell the partner when we move to another page (single-page sites don't reload).
  setInterval(() => {
    if (location.href === lastUrl) return;
    lastUrl = location.href;
    $("goRow").hidden = true;
    if (wanted) send({ type: "navigate", url: location.href });
  }, 1000);

  setInterval(() => {
    findVideo();
    if (!wanted || hostId !== peerId) return;
    const state = snapshot("heartbeat");
    if (state && !state.paused) send({ type: "playback", state });
  }, HEARTBEAT_MS);

  // Keep the socket alive through idle periods.
  setInterval(() => { if (wanted && socket?.readyState === 1) send({ type: "ping" }); }, 25000);

  window.__telebeeBookmarklet = {
    show() { host.style.display = ""; }
  };

  status.last = "Enter the same room code as on the Telebee site.";
  if ($("code").value) join($("code").value);
  if (!findVideo()) {
    const frames = document.querySelectorAll("iframe").length;
    status(frames
      ? "Joined. No video in this page itself: the player may be in a frame, which can't be synced."
      : "Press play on a movie; the video will be picked up automatically.");
  }
})();
