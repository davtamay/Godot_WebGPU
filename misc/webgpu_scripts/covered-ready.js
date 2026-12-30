// Count real, consecutive quiet samples behind the renderer's cover.
// The host must still wait for the cover to close, check all pending work,
// fence the final submission and recheck ownership before revealing.
// Godot leaves HoldPending unset until a frame has actually been held.
(function (host) {
 'use strict';
 // Reuse the renderer's bounded startup budget only behind a real cover.
 // The caller supplies the current device and its own frozen-scene predicate.
 host.GodotCoveredBudget = function (device, frozen) {
  if (!device || !frozen || host.document.hidden || host.__godotXRSession ||
      !host.document.getElementById('godot-webgpu-preparing')) return false;
  const plan = host.__godotWebGPUStartup;
  const owner = host.__godotWebGPUWarmOwners?.get(device);
  const stats = host.__godotWebGPUPackStats;
  return !!(plan?.imageQueueOwner?.has(device) && plan.desktopQueue && plan.marks?.main_pack_complete &&
   owner?.expected > 0 && owner.requested > 0 && !owner.watch && owner.stats === stats &&
   stats && !stats.failed && !stats.trim_failed);
 };
 host.GodotCoveredFrames = function (limit = 5, confirmScene = false) {
  let owner, token, frame, proof, streak = 0;
  return function observe(device, generation, tick, submitted, stable) {
   const current = confirmScene && device ? host.__godotWebGPUWarmOwners?.get(device) : null;
   if (proof) proof.coveredFrame = 0;
   if (proof !== current) streak = 0;
   proof = current;
   if (!device || !Number.isSafeInteger(tick) || !stable || submitted !== device ||
       host.document.hidden || host.__godotXRSession || host.__godotWebGPUCompilesPending !== 0 ||
       (host.__godotWebGPUHoldPending !== undefined && host.__godotWebGPUHoldPending !== 0) || host.__godotWebGPUPackPending !== 0 ||
       !(host.__godotWebGPUPackStats?.compiled > 0) || host.__godotWebGPUPackStats.failed || host.__godotWebGPUPackStats?.trim_failed) {
    streak = 0;
    return false;
   }
   if (owner !== device || token !== generation || tick !== frame + 1) streak = 0;
   owner = device;
   token = generation;
   frame = tick;
   streak = Math.min(streak + 1, limit);
   if (proof && limit >= 5 && Number.isSafeInteger(limit) && streak === limit && proof.stats === host.__godotWebGPUPackStats) {
    proof.coveredFrame = host.performance.now();
   }
   return streak === limit;
  };
 };
})(window);
