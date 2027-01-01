// A read-only source for a single reviewed offset, never an owner of a pack.
// The mount passes a WeakRef to the final immutable MEMFS backing buffer.
(function (root) {
 'use strict';
 const PAGE = 262144;
 function create(options) {
  const {enabled, origin, source, target, hash, bytes, offset, active} = options || {};
  if (enabled !== true || typeof WeakRef !== 'function' || typeof MessageChannel !== 'function' ||
      typeof active !== 'function' || typeof origin !== 'string' || !origin.startsWith('https://') && !origin.startsWith('http://') ||
      !source || !target || ![hash, source.sha, target.sha].every(h => typeof h === 'string' && /^[0-9a-f]{64}$/.test(h)) ||
      ![offset, bytes, source.size, target.size].every(Number.isSafeInteger) || offset < 0 || bytes <= 0 ||
      bytes > 8388608 || offset + bytes > source.size || bytes > target.size) return null;
  const a = source.sha, b = target.sha, size = source.size;
  function same(base) {
   try { return new URL(base).origin === origin && active() === true && source.sha === a &&
      source.size === size && target.sha === b; } catch { return false; }
  }
  let weak, current, version = 0;
  const stats = {offers:0, pages:0, sent:0, peak:0, hits:0, reused:0, fallback:0};
  function release() {
   version++;
   weak = undefined;
   current?.close();
  }
  function offer(ref) {
   release();
   if (ref instanceof WeakRef && ref.deref() instanceof ArrayBuffer && ref.deref().byteLength === size) {
    weak = ref;
    stats.offers++;
   }
  }
  function data(base, manifest, h, n) {
   if (!weak || manifest !== target || h !== hash || n !== bytes || !same(base)) return null;
   const buffer = weak.deref();
   if (!buffer || buffer.byteLength !== size) return null;
   return new Uint8Array(buffer, offset, bytes);
  }
  function open(base, manifest, signal, reload) {
   if (current || signal.aborted || reload.has(hash) || !data(base,manifest,hash,bytes)) return null;
   const owner = version;
   const {port1, port2} = new MessageChannel();
   let closed = false, next = 0;
   function close() {
    if (closed) return;
    closed = true;
    signal.removeEventListener('abort', close);
    port1.close();
    if (current?.close === close) current = undefined;
   }
   current = {close};
   signal.addEventListener('abort', close, {once:true});
   port1.onmessage = ({data:request}) => {
    const view = owner === version && !signal.aborted && !reload.has(hash) &&
     request === next && next < bytes && data(base,manifest,hash,bytes);
    if (!view) { port1.postMessage(null); close(); return; }
    const page = view.slice(next, Math.min(next + PAGE, bytes));
    next += page.length;
    stats.pages++; stats.sent += page.length; stats.peak = Math.max(stats.peak, page.length);
    port1.postMessage(page, [page.buffer]);
   };
   return {close, message:{port:port2, h:hash, n:bytes}, transfer:[port2]};
  }
  return {stats, release, offer, open, copy(base, manifest, h, n, dest) {
   if (current || !(dest instanceof Uint8Array) || dest.byteLength !== n) return false;
   const view = data(base,manifest,h,n);
   if (!view) return false;
   dest.set(view);
   return true;
  }};
 }
 // Self-contained for import into an existing same-origin worker. Pull one page
 // at a time, including an independent digest check before reporting a hit.
 async function receive(link,h,dst,sha,signal) {
  if (!link || link.h !== h || link.n !== dst.byteLength || !link.port) return false;
  const p = link.port;
  try {
   for (let pos = 0; pos < dst.byteLength;) {
    if (signal.aborted) return false;
    const page = await new Promise(resolve => {
     const timer = setTimeout(() => done(null), 500);
     const done = value => {
      clearTimeout(timer);
      p.onmessage = p.onmessageerror = null;
      resolve(value);
     };
     p.onmessage = event => done(event.data);
     p.onmessageerror = () => done(null);
     p.postMessage(pos);
    });
    if (!(page instanceof Uint8Array) || page.length !== Math.min(262144,dst.byteLength-pos)) return false;
    dst.set(page,pos);
    pos += page.byteLength;
   }
   return !signal.aborted && await sha(dst) === h;
  } catch { return false; } finally { p.close(); }
 }
 root.GodotBorrowedRange = Object.freeze({create, receive});
})(globalThis);
