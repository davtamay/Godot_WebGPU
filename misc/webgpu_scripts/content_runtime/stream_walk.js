// Compile validated additive local-space boxes to a stackless pre-order walk.
// Keep descriptor identity stable between queries. The output arrays belong
// to this walker and are valid only through the next call. No new per-leaf
// lists or callbacks are allocated while updating residency.
function godotStreamWalker(root, resolve = key => key) {
	const boxes = [], ends = [], starts = [], refs = [], keys = new Map();
	const values = [];
	function append(node) {
		const i = ends.push(0)-1;
		starts.push(refs.length);
		boxes.push(...node.c, ...node.r);
		if (node.children) {
			for (const child of node.children) append(child);
		} else {
			for (const [, key] of node.slots) {
				if (!keys.has(key)) {
					keys.set(key, values.length);
					values.push(resolve(key));
				}
				refs.push(keys.get(key));
			}
		}
		ends[i] = ends.length;
	}
	append(root);
	starts.push(refs.length);
	const bounds = Float64Array.from(boxes);
	const skip = Uint32Array.from(ends), begin = Uint32Array.from(starts);
	const indices = Uint32Array.from(refs);
	const selected = new Uint32Array(values.length), resident = new Uint32Array(values.length);
	const result = {wanted:[], retained:[], inspected:0};
	let epoch = 0;
	function inside(i,x,y,z,r2) {
		const dx = Math.max(0, Math.abs(bounds[i] - x) - bounds[i + 3]);
		const dy = Math.max(0, Math.abs(bounds[i+1] - y) - bounds[i + 4]);
		const dz = Math.max(0, Math.abs(bounds[i+2] - z) - bounds[i + 5]);
		return dx*dx + dy*dy + dz*dz <= r2;
	}
	return function walk(origin, predicted, radius, retention) {
		if (++epoch >= 0xffffffff) {
			selected.fill(0); resident.fill(0); epoch=1;
		}
		const valid = origin?.length===3 && predicted?.length===3 &&
			Number.isFinite(origin[0]) && Number.isFinite(origin[1]) && Number.isFinite(origin[2]) &&
			Number.isFinite(predicted[0]) && Number.isFinite(predicted[1]) && Number.isFinite(predicted[2]) &&
			Number.isFinite(radius) && radius>=0 && Number.isFinite(retention) && retention>=radius;
		const wanted=result.wanted, kept=result.retained;
		const r2=radius*radius, k2=retention*retention;
		let w=0, k=0, steps=0;
		for (let i=0; i<skip.length;) {
			steps++;
			const pos=6*i;
			const keep=!valid || inside(pos,origin[0],origin[1],origin[2],k2);
			const want=!valid || (keep && inside(pos,origin[0],origin[1],origin[2],r2)) ||
				inside(pos,predicted[0],predicted[1],predicted[2],r2);
			if (!want && !keep) { i=skip[i]; continue; }
			for (let j=begin[i]; j<begin[i+1]; ++j) {
				const id=indices[j];
				if (want && selected[id]!==epoch) { selected[id]=epoch; wanted[w++]=values[id]; }
				if (keep && resident[id]!==epoch) { resident[id]=epoch; kept[k++]=values[id]; }
			}
			i++;
		}
		wanted.length=w; kept.length=k; result.inspected=steps;
		return result;
	};
}
