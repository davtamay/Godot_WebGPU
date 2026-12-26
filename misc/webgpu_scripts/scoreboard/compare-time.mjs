// What a set of timed cases says. Each was played once per round.
export const MEASURES = ['interval', 'cpu', 'gpu', 'finished'];
// PlayCanvas does not change, so if its own times do, the device did.
export const MAX_DRIFT = 0.1;

const median = (values) => {
	const sorted = [...values].sort((a, b) => a - b);
	const middle = sorted.length >> 1;
	return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

// Of one engine in one scene: the middle of the rounds, and their range.
export function summarize(runs) {
	const good = runs.filter((r) => !r.problems.length);
	const summary = { rounds: good.length };
	for (const measure of MEASURES) {
		const values = good.map((r) => r.result[measure]?.median).filter((v) => v !== undefined);
		if (values.length === good.length && values.length) {
			summary[measure] = { value: median(values), low: Math.min(...values), high: Math.max(...values) };
		}
	}
	return summary;
}

// How many times as long a takes as b. It is only clear if no round of one lies
// within the rounds of the other, and one round alone says nothing.
export function ratio(a, b, measure) {
	const [x, y] = [a[measure], b[measure]];
	if (!x || !y || !y.value) {
		return null;
	}
	return { value: x.value / y.value, clear: a.rounds > 1 && b.rounds > 1 && (x.low > y.high || x.high < y.low) };
}

// A screen shows no more frames than it can, so two engines that both reach that
// are not equally fast: their CPU and GPU times say which has more to spare.
export function atLimit(a, b, shortest) {
	return a.interval.value <= shortest * 1.05 && b.interval.value <= shortest * 1.05;
}

// Why two cases may not be compared.
export function differences(a, b) {
	const problems = [];
	for (const key of ['objects', 'random', 'gpu', 'browser']) {
		if (a[key] !== b[key]) {
			problems.push(`${key}: ${a[key]} and ${b[key]}`);
		}
	}
	// The address bar of a phone may move the edge by a few pixels.
	const [p, q] = [a.width * a.height, b.width * b.height];
	if (!(Math.abs(p - q) <= 0.02 * q)) {
		problems.push(`size: ${a.width}x${a.height} and ${b.width}x${b.height}`);
	}
	return problems;
}

// runs: PlayCanvas's in one scene, in the order they were played.
export function drift(runs) {
	const values = runs.filter((r) => !r.problems.length).map((r) => (r.result.gpu ?? r.result.interval).median);
	return values.length > 1 ? values.at(-1) / values[0] - 1 : 0;
}
