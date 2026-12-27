// The same time in every run, for capture-startup.mjs.
//
// Two runs of a game differ in every picture where rain falls or a camera drives: each frame
// comes at another moment, and randomize() takes its seed from the clock. With this in the
// page, time passes in frames of equal length, from the moment the engine starts. No frame runs
// while the browser compiles pipelines, so neither the time nor how often the game took a
// random number depends on how long that takes, and none runs between two actions of a route.
// Random numbers are the same too.
//
// It is only put into the page that is tested, never into an export. Threads keep the real
// clock: what a game computes on them may still differ.

/** Runs in the page, before its own scripts. Self-contained: it is sent there as text. */
export function installSteadyClock(fps) {
    // The engine's main thread waits for the others in a loop that looks at the clock, which
    // must not move it. A loop that sleeps until a time comes has to get out, though: in a
    // frame that has run for this long, longer than a slow computer needs for its first ones,
    // each look takes a millisecond.
    const FRAME_LIMIT_MS = 60000, SETTLED_FRAMES = 2, EPOCH = Date.UTC(2026, 0, 1, 12);
    const real = { now: performance.now.bind(performance), request: requestAnimationFrame.bind(window), Date };
    const callbacks = new Map();
    let running = false, base = 0, ticks = 0, slept = 0, began = 0, zero = 0, seed = 1, next = 1, compiling = 0, waiting = false, settled = 0, target = null, firstHeld = false;

    // While the engine skips frames at the start, only the hold's count is kept up to date.
    const COUNTS = ['__godotWebGPUCompilesPending', '__godotWebGPUHoldPending', '__godotWebGPUPackPending'];
    const pending = () => COUNTS.some((name) => window[name] > 0);
    // The engine counts whole microseconds, so the time is always in the middle of one: added
    // to the time origin it is rounded by up to a quarter, which must not lead into another.
    const elapsed = () => Math.round(ticks * 1e6 / fps) + slept;
    const time = () => base + elapsed() / 1000 + 0.0005;
    const now = () => {
        if (!running) return real.now();
        if (real.now() - began > FRAME_LIMIT_MS) slept += 1000;
        return time();
    };
    const random = () => {
        seed = (seed + 0x6D2B79F5) | 0;
        let value = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
        return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
    };

    const schedule = () => {
        if (!waiting && (!running || !target || !target.reached)) {
            waiting = true;
            real.request(frame);
        }
    };
    const frame = () => {
        const before = ticks;
        waiting = false;
        began = real.now();
        if (running) {
            if (compiling) {
                schedule();
                return;
            }
            settled = pending() ? 0 : settled + 1;
            if (target && ticks >= target.tick && settled > SETTLED_FRAMES) {
                target.reached = true;
                target.resolve();
                return;
            }
            // Past the target only what still compiles is waited for.
            if (!firstHeld && !(target && ticks >= target.tick)) {
                ticks += 1 + Math.ceil(slept * fps / 1e6);
                slept = 0;
            }
        }
        const due = [...callbacks.values()], at = running ? time() : real.now();
        callbacks.clear();
        if (due.length || target) schedule();
        for (const callback of due) {
            try { callback(at); } catch (error) { reportError(error); }
        }
        // The engine held this frame back and ran nothing of the game: it took no time.
        if (running && window.__godotWebGPUHoldPending > 0) ticks = before;
        else firstHeld = false;
    };
    window.requestAnimationFrame = (callback) => {
        callbacks.set(next, callback);
        schedule();
        return next++;
    };
    window.cancelAnimationFrame = (id) => { callbacks.delete(id); };

    performance.now = now;
    Object.defineProperty(performance, 'timeOrigin', { value: Math.floor(performance.timeOrigin) });
    const date = () => (running ? EPOCH + Math.floor((ticks - zero) * 1000 / fps) : real.Date.now());
    window.Date = new Proxy(real.Date, {
        construct: (target_, args, made) => Reflect.construct(target_, args.length ? args : [date()], made),
        apply: () => new real.Date(date()).toString(),
        get: (target_, name) => (name === 'now' ? date : target_[name]),
    });
    Math.random = random;
    Crypto.prototype.getRandomValues = function (array) {
        const bytes = new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
        for (let i = 0; i < bytes.length; i++) bytes[i] = random() * 256;
        return array;
    };

    for (const name of ['createRenderPipelineAsync', 'createComputePipelineAsync']) {
        const original = GPUDevice.prototype[name];
        GPUDevice.prototype[name] = function (description) {
            compiling++;
            return original.call(this, description).finally(() => { compiling--; });
        };
    }

    // The engine draws its first frame inside main(), and reads the time 0 as "never". So one
    // frame's time has passed by then: since its driver made the first buffer, as it always does.
    const createBuffer = GPUDevice.prototype.createBuffer;
    GPUDevice.prototype.createBuffer = function (description) {
        if (running && ticks === zero) ticks++;
        return createBuffer.call(this, description);
    };

    // The time begins in the moment the engine's main() is called: how many frames the page
    // drew before it is different each time. The loader sets the function on its module.
    const begin = () => {
        if (!running) base = Math.floor(real.now() / 1000) * 1000;
        running = true;
        zero = ticks;
        slept = 0;
        began = real.now();
        seed = 1;
    };
    Object.defineProperty(Object.prototype, 'callMain', {
        configurable: true,
        set(main) {
            const value = (...args) => {
                begin();
                const result = main(...args);
                // If the engine held back the frame it draws in there, the next one is the
                // game's first, at the same time as in a run that did not have to wait.
                firstHeld = window.__godotWebGPUHoldPending > 0;
                return result;
            };
            Object.defineProperty(this, 'callMain', { value, configurable: true, enumerable: true, writable: true });
        },
    });

    window.__steadyClock = {
        real: real.now,
        running: () => running,
        /** Milliseconds since the engine started. */
        time: () => (ticks - zero) * 1000 / fps,
        /** Draws frames up to that time and until nothing compiles, then draws no more. */
        runTo: (milliseconds) => new Promise((resolve) => {
            target = { tick: zero + Math.ceil(milliseconds * fps / 1000 - 1e-6), resolve, reached: false };
            settled = 0;
            schedule();
        }),
        /** Draws frames without an end again. */
        release: () => {
            target = null;
            schedule();
        },
    };
}

// The start-up screen is over at a slightly different time in each run. Routes begin at the
// next whole multiple of this, which is the same one.
const BEGIN_MS = 4000;

/** Plays a route's times on the page: on the steady clock, or on the real one without it. */
export class RouteClock {
    #page;
    #fps;
    #time = 0;

    constructor(page, fps) {
        this.#page = page;
        this.#fps = fps;
    }

    async install() {
        if (this.#fps) await this.#page.addInitScript(installSteadyClock, this.#fps);
    }

    /** The real time since the page was opened, for measurements. */
    now() {
        return this.#page.evaluate(() => (window.__steadyClock?.real ?? performance.now.bind(performance))());
    }

    async begin() {
        if (!this.#fps) return;
        const time = await this.#page.evaluate(() => (window.__steadyClock.running() ? window.__steadyClock.time() : null));
        if (time === null) throw new Error('The steady clock did not start: the page never called the engine\'s callMain()');
        this.#time = (Math.floor(time / BEGIN_MS) + 1) * BEGIN_MS;
        await this.#run();
    }

    async wait(milliseconds) {
        if (!this.#fps) {
            await this.#page.waitForTimeout(milliseconds);
            return;
        }
        this.#time += milliseconds;
        await this.#run();
    }

    async press(key, milliseconds) {
        if (!this.#fps) {
            await this.#page.keyboard.press(key, { delay: milliseconds });
            return;
        }
        await this.#page.keyboard.down(key);
        await this.wait(Math.max(milliseconds, 1000 / this.#fps));
        await this.#page.keyboard.up(key);
    }

    async frames(count) {
        if (this.#fps) {
            await this.wait(count * 1000 / this.#fps);
            return;
        }
        await this.#page.evaluate((left) => new Promise((resolve) => {
            const next = () => (left-- > 0 ? requestAnimationFrame(next) : resolve());
            next();
        }), count);
    }

    #run() {
        return this.#page.evaluate((time) => window.__steadyClock.runTo(time), this.#time);
    }
}
