// Delay starting optional work competing with a stream of visible objects.
// Once admitted, never suspend an in-flight decode or its cleanup.
function godotForegroundWindow({ graceMs = 800, busyMs = 2600, deadlineMarginMs = 6000 } = {}) {
	if (![graceMs, busyMs, deadlineMarginMs].every(value => Number.isFinite(value) && value >= 0) || busyMs < graceMs) {
		throw new RangeError('Invalid preparation intervals');
	}
	let generation, entered, admitted = false, firstCount = null, active = false;
	return function canStart(input) {
		const { epoch, visibleAt, now, profile, readyCount, etaMs, required, hidden, immersive } = input;
		if (!Number.isSafeInteger(epoch) || !Number.isFinite(now) || !Number.isFinite(visibleAt) || visibleAt > now) return false;
		if (epoch !== generation || visibleAt !== entered) {
			generation = epoch;
			entered = visibleAt;
			admitted = active = false;
			firstCount = null;
		}
		if (hidden) return false;
		if (admitted) return true;
		if (Number.isSafeInteger(readyCount) && readyCount >= 0) {
			if (firstCount === null) firstCount = readyCount;
			if (readyCount > firstCount) active = true;
		}
		// On limited worker pools a simultaneous render, stream and second
		// decoder can turn a background upload into a visible long task.
		const limited = !immersive && profile?.driver === 'webgpu' && !profile.xrCompatible &&
			profile.godotWorkers > 0 && profile.godotWorkers <= 4;
		const urgent = Number.isFinite(etaMs) && etaMs >= 0 && etaMs <= deadlineMarginMs;
		const hold = limited && active && !urgent ? busyMs : graceMs;
		admitted = required === true || now - visibleAt >= hold;
		return admitted;
	};
}
