// Optional host diagnostic. Sample once at a consistent point in each
// displayed scene tick. No extra RAF, network calls or frame history.
function createCadenceProbe() {
	let owner = null;
	let last = null;
	let time = 0;
	let intervals = 0;
	let late = 0;
	let afterSkip = 0;
	let longCPU = 0;
	let early = 0;
	let skipped = 0;
	return {
		sample(now, controller) {
			const current = controller?.snapshot?.();
			if (current && last && owner === controller && now >= time && current.ticks === last.ticks + 1 &&
					current.follows >= last.follows && current.advanced >= last.advanced) {
				intervals++;
				early += current.advanced - last.advanced;
				skipped += current.follows - last.follows;
				if (now - time > 50) {
					late++;
					if (current.follows > last.follows) afterSkip++;
					if (current.lastRender > 18) longCPU++;
				}
			}
			time = now;
			owner = controller;
			last = current;
		},
		breakSequence() {
			owner = last = null;
		},
		summary() {
			return { intervals, late, afterSkip, longCPU, early, skipped };
		},
	};
}
