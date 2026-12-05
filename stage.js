// Rendering shared by the side panel and the pop-out: the partner's video, the
// self-view and the mic/camera buttons. Elements are passed in (captured once)
// so this keeps working after the stage is moved into a Picture-in-Picture window.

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

export function renderStage(state, els, { compact = false } = {}) {
  const { partner } = state;
  bindStream(els.remoteVideo, state.remoteStream);
  bindStream(els.localVideo, state.localStream);

  const hasVideo = Boolean(state.remoteStream?.getVideoTracks().length);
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
  const mic = state.localStream?.getAudioTracks()[0];
  const camera = state.localStream?.getVideoTracks()[0];
  for (const [button, track] of [[els.micBtn, mic], [els.cameraBtn, camera]]) {
    const on = Boolean(track?.enabled);
    button.setAttribute("aria-pressed", String(on));
    button.classList.toggle("muted-off", Boolean(track) && !on);
    button.classList.toggle("denied", state.mediaDenied && !track);
  }
  els.self.classList.toggle("live", Boolean(camera?.enabled));
}
