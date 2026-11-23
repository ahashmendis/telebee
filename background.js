chrome.action.onClicked.addListener(async (tab) => {
  if (tab.id) await chrome.sidePanel.open({ tabId: tab.id });
});

// If the pop-out window is closed with its X button the call ends there, so
// forget the hand-off. A hand-back to the side panel keeps it (redock).
chrome.windows.onRemoved.addListener(async (windowId) => {
  const { popout } = await chrome.storage.session.get("popout");
  if (popout && popout.popoutWindowId === windowId && !popout.redock) {
    await chrome.storage.session.remove("popout");
  }
});
