import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const code = readFileSync(new URL('../../platform/web/js/engine/adaptive.js', import.meta.url), 'utf8');
const controller = runInNewContext(code + '\nWebAdaptive.foveation()');
const session = { frameRate: 90, visibilityState: 'visible' };
let layer = { fixedFoveation: 0 };
let time = 0;
function feed(count, periods = 2, cpu = 3, views = 2, valid = true, manual = false) {
	for (let n = 0; n < count; n++) {
		time += 1000 * periods / 90;
		controller.sample(session, layer, time, cpu, views, valid, manual);
	}
	return layer.fixedFoveation;
}
assert.equal(controller.read(), null);
assert.equal(feed(60, 2, 11), 0);
assert.equal(feed(90, 6), 0);
assert.equal(feed(80, 2, 2, 0), 0);
assert.equal(feed(80, 2, 2, 2, false), 0);
assert.equal(feed(50), 0);
session.visibilityState = 'hidden';
assert.equal(feed(300), 0);
session.visibilityState = 'visible';
assert.equal(feed(50), 0);
assert.equal(feed(24), 0.125);
assert.equal(feed(420), 0.625);
assert.equal(feed(265, 1), 0.625);
assert.equal(feed(100, 1), 0.5);
assert.equal(feed(1600, 1), 0);
assert.equal(controller.read().changes, 10);
assert(Object.isFrozen(controller.read()));
assert.equal(feed(180, 2, 3, 2, true, true), 0);
assert.equal(feed(180), 0);
assert.equal(controller.read().status, 'manual');
layer = { fixedFoveation: 0.25 };
feed(10);
layer.fixedFoveation = 0;
assert.equal(feed(180), 0);
assert.equal(controller.read().status, 'manual');
layer = { fixedFoveation: null };
assert.equal(feed(180), null);
assert.equal(controller.read().status, 'unsupported');
let writes = 0;
layer = { get fixedFoveation() { return 0; }, set fixedFoveation(v) { writes++; throw Error('denied'); } };
assert.equal(feed(180), 0);
assert.equal(writes, 1);
layer = { fixedFoveation: 0 };
assert.equal(feed(50), 0);
session.frameRate = undefined;
assert.equal(feed(90), 0);
session.frameRate = 90;
assert.equal(feed(40), 0);
assert.equal(feed(39), 0.125);
console.log('PASS XR pacing, headroom, bounds, explicit zero, hidden and missing frames, clock and layer changes, failed writes and recovery');
