// Export shell helper for a plain, asynchronous, non-XR Play button.
// This function intentionally uses no global state and has no module dependencies.
// Call const attach = preparePlayIntent(button) after insertion and
// attach(ordinaryPlayHandler) when application initialization is complete.
export function preparePlayIntent(button) {
 if (!button || button.onclick || button.disabled || button.hidden || document.hidden ||
     button.hasAttribute('aria-busy') || button.closest('[inert]')) return null;
 let requested = false;
 let done = false;
 function clear() {
  if (!requested) return;
  requested = false;
  button.disabled = false;
  button.removeAttribute('aria-busy');
 }
 function cancel() {
  clear();
 }
 function checkVisibility() {
  if (document.hidden) cancel();
 }
 function intent(ev) {
  if (!ev.isTrusted || ev.defaultPrevented || done || requested || document.hidden ||
      button.hidden || button.disabled || button.closest('[inert]')) return;
  requested = true;
  button.disabled = true;
  button.setAttribute('aria-busy', 'true');
 }
 function attach(handler) {
  if (done || typeof handler !== 'function') return false;
  done = true;
  window.removeEventListener('pagehide', cancel);
  document.removeEventListener('visibilitychange', checkVisibility);
  const active = button.onclick === intent && button.isConnected;
  const launch = requested && active && !document.hidden && !button.hidden && !button.closest('[inert]');
  clear();
  if (!active) return false;
  button.onclick = handler;
  if (launch) handler.call(button);
  return true;
 }
 button.onclick = intent;
 document.addEventListener('visibilitychange', checkVisibility);
 window.addEventListener('pagehide', cancel);
 return attach;
}

// Export-time snippets for projects opting into a non-activation-sensitive Play action.
// The loader owns all policy, resource validation, opt-outs and adoption of the single scene lead.
export function playIntentSource(id) {
 if (typeof id !== 'string' || !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(id)) throw Error('Invalid button ID');
 return `;(() => {
 if (window.__godotAttachPlay || window.__godotXRSession || !window.isSecureContext ||
    !window.crossOriginIsolated || !navigator.gpu || navigator.userAgentData?.mobile !== false) return;
 const attach = (${preparePlayIntent.toString()})(document.getElementById(${JSON.stringify(id)}));
 if (attach) window.__godotAttachPlay = attach;
})();`;
}

export function attachPlay(button, ordinaryHandler) {
 const attach = window.__godotAttachPlay;
 delete window.__godotAttachPlay;
 if (typeof attach !== 'function' || !attach(ordinaryHandler)) {
  if (!button.onclick) button.onclick = ordinaryHandler;
 }
}

export function leadScene(config) {
 if (typeof window === 'undefined' || window.__godotXRSession || !config ||
     navigator.userAgentData?.mobile !== false) return;
 window.Engine?.prepareSceneLead?.(config, { parts: 1 });
}
