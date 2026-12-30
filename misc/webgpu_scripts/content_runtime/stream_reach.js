/* Walk a validated additive box hierarchy once for current, predicted and
 * retained sets. This is for radial residency, independent of camera facing.
 * The caller owns prioritization. Input nodes have c/r triples and either
 * children or slots whose second field is a content identifier. */
function godotStreamReach(tree, origin, predicted, reach, retention) {
	const wanted = new Set();
	const retained = new Set();
	let inspected = 0;
	const valid = [origin, predicted].every(p => p?.length === 3 && Array.from(p).every(Number.isFinite)) &&
		Number.isFinite(reach) && reach >= 0 && Number.isFinite(retention) && retention >= reach;
	function inside(n, p, radius) {
		const x = Math.max(0, Math.abs(n.c[0] - p[0]) - n.r[0]);
		const y = Math.max(0, Math.abs(n.c[1] - p[1]) - n.r[1]);
		const z = Math.max(0, Math.abs(n.c[2] - p[2]) - n.r[2]);
		return x * x + y * y + z * z <= radius * radius;
	}
	function visit(n) {
		inspected++;
		const keep = !valid || inside(n, origin, retention);
		const want = !valid || (keep && inside(n, origin, reach)) || inside(n, predicted, reach);
		if (!keep && !want) return;
		if (n.children) {
			for (const child of n.children) visit(child);
			return;
		}
		for (const slot of n.slots) {
			if (want) wanted.add(slot[1]);
			if (keep) retained.add(slot[1]);
		}
	}
	visit(tree);
	return { wanted, retained, inspected };
}
