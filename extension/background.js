// Service worker. The popup closes when the user clicks into the page to map a field, and a content
// script cannot reopen it, so mapper.js messages us after a capture and we reopen it here.
chrome.runtime.onMessage.addListener((msg, sender) => {
  if (!msg || msg.type !== 'mapping-done') return;
  const windowId = sender.tab && sender.tab.windowId;
  chrome.action.openPopup(windowId ? { windowId } : undefined).catch(() => {
    // Older Chrome or no focused window: leave a badge so the user knows to click the icon.
    chrome.action.setBadgeBackgroundColor({ color: '#1a73e8' });
    chrome.action.setBadgeText({ text: '✓' });
  });
});

// Clear the fallback badge once the popup has been opened (it sends this on load).
chrome.runtime.onMessage.addListener((msg) => {
  if (msg && msg.type === 'popup-opened') chrome.action.setBadgeText({ text: '' });
});
