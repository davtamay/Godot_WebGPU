// Judges the counts of work.mjs. No browser needed, so test-compare-work.mjs
// covers the rules.

// A build fails when it does more of these per frame than the baseline.
export const GATED = ['calls', 'draws', 'draws_encoded', 'color_triangles', 'depth_triangles', 'indirect_draws', 'passes', 'submits',
	'upload_bytes', 'bind_groups_created', 'buffers_created', 'textures_created', 'pipelines_created', 'buffer_bytes', 'texture_bytes'];
const TOLERANCE = 0.02;
// Below these a difference is not worth a failure, however large in percent.
const SLACK = { calls: 5, upload_bytes: 1024, buffer_bytes: 65536, texture_bytes: 65536 };

export const metricsOf = (result) => ({ ...result.per_frame, ...result.memory });

export function compareWork(baseline, current) {
	const worse = [];
	const better = [];
	for (const name of Object.keys(baseline)) {
		if (!current[name]) {
			worse.push(`${name}: in the baseline, but it did not run`);
		}
	}
	for (const [name, metrics] of Object.entries(current)) {
		const before = baseline[name];
		if (!before) {
			worse.push(`${name}: not in the baseline (record it with --update)`);
			continue;
		}
		for (const metric of GATED) {
			const from = before[metric];
			const to = metrics[metric];
			if (!Number.isFinite(from) || !Number.isFinite(to)) {
				worse.push(`${name}: ${metric} is missing`);
				continue;
			}
			const allowed = Math.max(from * TOLERANCE, SLACK[metric] ?? 0.5);
			if (Math.abs(to - from) > allowed) {
				const percent = from ? ` (${to > from ? '+' : ''}${((to - from) / from * 100).toFixed(1)}%)` : '';
				(to > from ? worse : better).push(`${name}: ${metric} ${from} -> ${to}${percent}`);
			}
		}
	}
	return { worse, better };
}

// Two engines that draw different scenes must not be compared. Each culls with
// its own bounds, so the triangles may differ some.
export function compareScenes(a, b) {
	const problems = [];
	for (const key of ['objects', 'random', 'width', 'height']) {
		if (a.info[key] !== b.info[key]) {
			problems.push(`${key} ${a.info[key]} against ${b.info[key]}`);
		}
	}
	const [x, y] = [a, b].map((r) => r.result.per_frame.color_triangles);
	if (Math.abs(x - y) > 0.1 * Math.max(x, y)) {
		problems.push(`triangles ${x} against ${y}`);
	}
	return problems;
}
