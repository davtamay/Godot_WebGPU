// Load one bounded page behind the opening cover. The reader must validate
// the length and digest and respect the per-attempt cancellation controller.
function godotAnchoredPage(entries, read, stats) {
 const buffers = new Map(), active = new Set(), unique = new Map();
 let failed = null, released = false;
 for (const [id, item] of Object.entries(entries)) {
  if (!/^(0|[1-9]\d*)$/.test(id) || !Number.isSafeInteger(+id) ||
      !Number.isSafeInteger(item.n) || item.n < 1 || !/^[a-f0-9]{64}$/.test(item.h))
   throw Error('Invalid anchored page entry');
  const ref = unique.get(item.h);
  if (ref && ref.item.n !== item.n) throw Error('Conflicting asset size');
  if (ref) ref.ids.push(+id);
  else unique.set(item.h, { item, ids: [+id] });
 }
 if (!unique.size) throw Error('Empty anchored page');
 function clear() {
  for (const owner of active) owner.abort();
  buffers.clear();
 }
 const queue = unique.values();
 async function worker() {
  for (const { item, ids } of queue) {
   for (let attempt = 0; attempt < 3; attempt++) {
    if (released || failed) return;
    const owner = new AbortController();
    active.add(owner);
    try {
     stats.requests++;
     const data = await read(item, owner);
     if (released || failed) return;
     if (owner.signal.aborted || data?.byteLength !== item.n) throw Error('Incomplete asset');
     for (const id of ids) buffers.set(id, data);
     stats.bytes += data.byteLength;
     stats.verified++;
     break;
    } catch (e) {
     if (released || failed) return;
     if (attempt === 2) {
      failed = String(e) || 'Page unavailable';
      stats.errors++;
      clear();
      throw e;
     }
    } finally {
     active.delete(owner);
    }
   }
  }
 }
 const count = Object.keys(entries).length;
 const promise = Promise.all(Array.from({ length: Math.min(3, unique.size) }, worker));
 promise.catch(() => {}); // Synchronous engine polling also observes error().
 return {
  promise,
  complete: () => !released && buffers.size === count,
  get: id => buffers.get(id),
  error: () => failed,
  release() { released = true; clear(); },
 };
}
