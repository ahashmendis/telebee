document.querySelector("#open").addEventListener("click", async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) return window.close();

  // Desktop Chrome has a side panel; browsers without one (Orion on iPad) get
  // the floating panel injected into the page instead.
  let opened = false;
  if (chrome.sidePanel?.open) {
    try {
      await chrome.sidePanel.open({ tabId: tab.id });
      opened = true;
    } catch {}
  }
  if (!opened) {
    try {
      await chrome.tabs.sendMessage(tab.id, { type: "TOGGLE_OVERLAY" });
    } catch {
      document.querySelector("#hint").textContent =
        "Telebee can't run on this page. Open a normal website and try again.";
      return;
    }
  }
  window.close();
});
