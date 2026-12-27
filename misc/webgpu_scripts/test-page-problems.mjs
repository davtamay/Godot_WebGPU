import assert from 'node:assert/strict';
import { PageProblems } from './page-problems.mjs';

const quiet = new PageProblems();
quiet.message('log', 'Godot Engine v4.9');
quiet.message('warning', 'something harmless');
assert.equal(quiet.total, 0);
assert.equal(quiet.messages.length, 2);

const single = new PageProblems();
single.message('log', 'SCRIPT ERROR: Invalid call\n   in main.gd');
assert.equal(single.summary(), 'The page reported an error: SCRIPT ERROR: Invalid call in main.gd');

// Two errors in each of 100,000 frames, one of them with a number of its own.
const flood = new PageProblems(), started = Date.now();
flood.message('error', 'WARNING: Attempting to fallback to the Mobile renderer.');
flood.message('error', '   at: RendererCompositorRD (renderer_compositor_rd.cpp:379)');
for (let i = 0; i < 100000; i++) {
    flood.message('error', 'ERROR: Parameter "shader" is null.');
    flood.message('error', `ERROR: Frame ${i}`);
}
assert.equal(flood.total, 200002);
assert.equal(flood.messages.length + flood.messagesDropped, 200002);
assert.equal(flood.list().find(({ text }) => text.includes('Parameter')).count, 100000);
assert.match(flood.summary(), /^The page reported 199 different errors, first: WARNING: Attempting to fallback/);
assert.ok(JSON.stringify([flood.messages, flood.list()]).length < 1e6);
assert.ok(Date.now() - started < 5000, 'A flood of errors must not slow the run down');
console.log('PASS: page problems are counted and the first is named');
