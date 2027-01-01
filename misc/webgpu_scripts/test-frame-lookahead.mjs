import assert from 'node:assert/strict';
import test from 'node:test';
import planner from './content_runtime/frame_lookahead.js';

test('predicts only after stable motion, withdraws for reversals, jumps, dwell and new worlds', () => {
	const p = planner();
	let t = 0;
	function at(m, epoch = 1) {
		p.frame(t += 90, epoch, 30);
		return p.observe('room', m, 1600);
	}
	assert(!at(4) && !at(3.7) && at(3.4));
	assert(!at(4) && !at(3.7) && at(3.4));
	assert(!at(0.1));
	assert(!at(4) && !at(3.7) && at(3.4));
	for (let i = 0; i < 5; i++) at(3.4);
	assert.equal(p.eta(), Infinity);
	assert(!at(3.1) && at(2.8));
	assert(!at(2.5, 2));
	assert(!at(2.2, 2) && at(1.9, 2));
	t += 950;
	assert(!at(1.6, 2));
	assert.equal(p.stats.reversals, 2);
});

test('destination latency advances requests with a bounded lead', () => {
	const p = planner();
	p.learn('room', 6000);
	for (const [i, distance] of [14, 13.7, 13.4].entries()) {
		p.frame(100 * i, 1, 20);
		assert.equal(p.observe('room', distance, 1000), i === 2);
	}
	assert(!p.observe('other', 10, 1000));
	p.learn('other', 50000);
	for (const t of [300, 400]) {
		p.frame(t, 1, 20);
		assert(!p.observe('other', 10 - (t - 200) / 1000 * .5, 1000));
	}
});

test('never rescue on sustained pressure, near a deadline or with pending work at the cap', () => {
	const p = planner();
	for (let i = 0; i < 25; i++) {
		p.frame(i * 16, 1, 16, true);
		assert(!p.admit('render', i * 16));
		assert(p.admit('render', i * 16, 8, true));
	}
	p.frame(400, 1, 16);
	assert(!p.admit('render', 400));
	p.frame(416, 1, 16);
	assert(!p.admit('render', 416, 6));
	assert(!p.admit('render', 431));
	p.frame(432, 1, 16);
	assert(p.admit('render', 433));
	assert(p.admit('stage', 434));
	assert(!p.admit('asset', 435));
	for (const [time, cpu, gpu] of [[448, 13, 0], [464, 0, 25], [496, 0, 0]]) {
		p.frame(time, 1, 16, false, cpu, gpu);
		assert(!p.admit('asset', time));
	}
	assert(p.admit('render', 1000)); // stale host
	p.reset();
	assert(p.admit('render', 1020));
});

test('ordinary jitter does not exhaust slack, high refresh can service a large slice on an idle frame', () => {
	const p = planner();
	for (let t = 0; t < 800; t += 36) {
		p.frame(t, 1, 1000 / 30);
		assert(p.admit('stage', t));
		assert(p.admit('render', t));
		assert(!p.admit('asset', t));
	}
	p.charge('render', 8);
	for (let t = 900; t < 1010; t += 10) {
		p.frame(t, 2, 10);
		assert(!p.admit('render', t));
	}
	p.frame(1010, 2, 10);
	assert(p.admit('render', 1011));
	assert(!p.admit('motion', 1011));
	assert.equal(p.stats.protected, 1);
});

test('a costly synchronous submission blocks the next speculative slice immediately', () => {
	const p = planner();
	p.frame(10, 1, 16);
	assert(p.admit('render', 10));
	p.charge('render', 3);
	assert(!p.admit('asset', 13));
	assert(p.admit('asset', 13, 0, true));
	p.frame(26, 1, 16);
	assert(p.admit('asset', 27));
});

test('recover one requested background render job after a measured quiet approach', () => {
	for (const mode of ['busy','clear','gpu','cpu','late','reversal','pending','staged']) {
		const p = planner();
		let at = 0;
		for (let i = 0; i < 6; i++) {
			at += 30;
			p.frame(at, 1, 30, true, 3, 0);
			p.observe('hall', 8 - i * 0.1, 1500);
			assert(!p.admit('render', at + 1));
		}
		// The first 2 motion samples alone cannot authorize a reversal.
		for (let i = 6; i < 10; i++) {
			at += mode === 'late' ? 48 : 30;
			p.frame(at, 1, 30, true, mode === 'cpu' ? 17 : 3, mode === 'gpu' ? 32 : 0);
			p.observe('hall', mode === 'reversal' ? 10 : 8 - i * 0.1, 1500);
		}
		assert.equal(p.admit('render', at + (mode === 'busy' ? 24 : 2), mode === 'pending' ? 1 : 0),
			mode === 'clear' || mode === 'staged', mode);
		assert(!p.admit('render', at + 25, mode === 'pending' ? 1 : 0));
		assert(!p.admit('stage', at + 26));
		if (mode === 'clear') assert.equal(p.stats.recovered, 1);
	}
});
