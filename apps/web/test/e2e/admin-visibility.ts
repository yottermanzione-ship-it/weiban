/** Headless Chromium keeps tabs visible. Supply the Page Visibility state and its real DOM event. */
export function setAdminVisibility(state: string) {
  if (state !== 'visible' && state !== 'hidden')
    throw new Error('Unexpected test visibility state');
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: state });
  Object.defineProperty(document, 'hidden', { configurable: true, value: state === 'hidden' });
  document.dispatchEvent(new Event('visibilitychange'));
}
