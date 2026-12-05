// Rendering shared by the side panel and the pop-out: the partner's video, the
// self-view and the mic/camera buttons. Elements are passed in (captured once)
// so this keeps working after the stage is moved into a Picture-in-Picture window.
//
// "state" is either a session's own state (overlay mode) or the mirror the
// engine client keeps, which carries localMic / localCam / remoteHasVideo
// instead of real tracks.

export function stageEls(root = document) {
  const q = selector => root.querySelector(selector);
  return {
    remoteVideo: q("#remoteVideo"),
    remoteEmpty: q("#remoteEmpty"),
    remoteAvatar: q("#remoteAvatar"),
    remoteText: q("#remoteText"),
    remoteName: q("#remoteName"),
    remoteMuted: q("#remoteMuted"),
    localVideo: q("#localVideo"),
    self: q("#self"),
    micBtn: q("#micBtn"),
    cameraBtn: q("#cameraBtn")
  };
}

// Browsers (iOS especially) refuse to start sound without a tap. If that
// happens, retry on the next tap anywhere in the panel.
function play(video) {
  video.play().catch(() => {
    document.addEventListener("pointerdown", () => video.play().catch(() => {}), { once: true });
  });
}

export function bindStream(video, stream) {
  if (video.srcObject === stream) return;
  video.srcObject = stream;
  if (stream) play(video);
}

const trackInfo = track => (track ? { present: true, enabled: track.enabled } : { present: false, enabled: false });
const localMic = state => state.localMic || trackInfo(state.localStream?.getAudioTracks()[0]);
const localCam = state => state.localCam || trackInfo(state.localStream?.getVideoTracks()[0]);

export function renderStage(state, els, { compact = false } = {}) {
  const { partner } = state;
  bindStream(els.remoteVideo, state.remoteStream);
  bindStream(els.localVideo, state.localStream);

  const hasVideo = state.remoteHasVideo ?? Boolean(state.remoteStream?.getVideoTracks().length);
  const showVideo = Boolean(partner) && hasVideo &&
    state.callState === "connected" && partner.camera !== false;

  els.remoteVideo.style.visibility = showVideo ? "visible" : "hidden";
  els.remoteEmpty.hidden = showVideo;
  els.remoteName.hidden = !partner;
  els.remoteName.textContent = partner?.name || "";
  els.remoteMuted.hidden = !(partner && partner.mic === false);
  els.remoteAvatar.textContent = (partner?.name || "?").charAt(0).toUpperCase();

  let text;
  if (!partner) {
    text = compact ? "Waiting for partner…" : `Waiting for someone to join…\nShare code ${state.roomCode}`;
  } else if (state.callState === "connected") {
    text = `${partner.name}'s camera is off`;
  } else if (state.callState === "failed") {
    text = "Connection failed. Retrying…";
  } else {
    text = `Connecting to ${partner.name}…`;
  }
  els.remoteText.textContent = text;
  els.remoteText.style.whiteSpace = "pre-line";

  renderMediaButtons(state, els);
}

export function renderMediaButtons(state, els) {
  const mic = localMic(state);
  const camera = localCam(state);
  for (const [button, track] of [[els.micBtn, mic], [els.cameraBtn, camera]]) {
    button.setAttribute("aria-pressed", String(track.enabled));
    button.classList.toggle("muted-off", track.present && !track.enabled);
    button.classList.toggle("denied", state.mediaDenied && !track.present);
  }
  els.self.classList.toggle("live", camera.enabled);
}
