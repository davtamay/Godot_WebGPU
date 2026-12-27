import assert from 'node:assert/strict';
import { PageProblems } from './page-problems.mjs';

const problems = (...messages) => {
    const found = new PageProblems();
    for (const [type, text] of messages) found.message(type, text);
    return found;
};

// What push_warning() and the engine's own warnings write, all of it with console.error().
const warned = problems(['log', 'Godot Engine v4.9'], ['error', 'USER WARNING: Low battery'], ['error', '   at: push_warning (core/variant/variant_utility.cpp:1034)'],
    ['error', 'GDScript backtrace (most recent call first):'], ['error', '    [0] _ready (res://menu.gd:4)'], ['error', 'WARNING: Nothing to worry about'],
    ['error', 'Blocking on the main thread is very dangerous, see https://emscripten.org']);
assert.equal(warned.total, 0);
assert.deepEqual(warned.warnings().map(({ text }) => text.slice(0, 12)), ['USER WARNING', 'WARNING: Not', 'Blocking on ']);
assert.equal(warned.messages.length, 7);

// Errors on any channel.
for (const [type, text] of [['error', 'USER ERROR: Bad save'], ['error', 'Uncaught (in promise) TypeError'], ['log', 'SCRIPT ERROR: Invalid call'],
    ['log', 'ERROR: No such file'], ['warning', 'GPUValidationError: x'], ['error', 'WARNING: The device was lost'], ['error', "ERROR: Class 'Decal' was left out of this build"]]) {
    assert.equal(problems([type, text]).total, 1, text);
}
assert.equal(problems(['log', 'SCRIPT ERROR: Invalid call\n   in main.gd']).summary(), 'The page reported an error: SCRIPT ERROR: Invalid call in main.gd');

// Two errors in each of 100,000 frames, one of them with a number of its own.
const flood = problems(['error', 'WARNING: Attempting to fallback to the Mobile renderer.']), started = Date.now();
for (let i = 0; i < 100000; i++) {
    flood.message('error', 'ERROR: Parameter "shader" is null.');
    flood.message('error', `ERROR: Frame ${i}`);
}
flood.message('error', 'WARNING: Too late to be the cause');
assert.equal(flood.total, 200000);
assert.equal(flood.messages.length + flood.messagesDropped, 200002);
assert.equal(flood.errors()[0].count, 100000);
assert.equal(flood.summary(), 'The page reported 200 different errors, first: ERROR: Parameter "shader" is null. (before it: WARNING: Attempting to fallback to the Mobile renderer.)');
assert.ok(JSON.stringify([flood.messages, flood.errors()]).length < 1e6);
assert.ok(Date.now() - started < 5000, 'A flood of errors must not slow the run down');
// A page without an icon makes the browser ask for /favicon.ico, which nothing answers without
// a network. Any other file that does not load is held against the game, by its name.
const files = new PageProblems();
files.message('error', 'Failed to load resource: net::ERR_FAILED', 'http://127.0.0.1:1/favicon.ico');
assert.equal(files.total, 0);
files.message('error', 'Failed to load resource: net::ERR_FAILED', 'http://127.0.0.1:1/game.pck?v=2');
assert.equal(files.total, 1);
assert.match(files.summary(), /ERR_FAILED \(\/game\.pck\)/);
files.message('error', 'ERROR: It broke', 'http://127.0.0.1:1/favicon.ico');
assert.equal(files.total, 2, 'Only the request itself is let through');

console.log('PASS: page problems are counted, warnings are kept apart, and the first error is named');
