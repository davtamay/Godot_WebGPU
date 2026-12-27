// What a page reported while a route was played, for capture-startup.mjs.
//
// Godot writes warnings to the same console channel as errors. A game may warn; only errors
// are held against it. It can report the same one in every frame, so equal ones are counted,
// not kept. What goes wrong first usually causes the rest: it is the one the summary names.
const DIFFERENT_LIMIT = 200, MESSAGE_LIMIT = 5000, SUMMARY_LENGTH = 500;
const SEVERE = /GPUValidationError|Invalid CommandBuffer|device was lost|SCRIPT ERROR/; // Also inside a warning.
const ERROR = /^(USER )?ERROR:/;
const WARNING = /^(USER )?WARNING:|^Blocking on the main thread/;
// "   at: ..." and the script's calls come as messages of their own, after what they belong to.
const DETAIL = /^\s+(at: |\[\d+\])|^\S+ backtrace \(most recent call first\)/;

const NOT_LOADED = /^Failed to load resource:/;

const count = (counts, text) => {
    if (counts.has(text) || counts.size < DIFFERENT_LIMIT) counts.set(text, (counts.get(text) ?? 0) + 1);
};
const list = (counts) => [...counts].map(([text, times]) => ({ text, count: times }));
const line = (text) => text.replace(/\s+/g, ' ').trim().slice(0, SUMMARY_LENGTH);

export class PageProblems {
    messages = [];
    messagesDropped = 0;
    total = 0;
    #errors = new Map();
    #warnings = new Map();
    #before = null;

    // The browser names a file that did not load only as the place the message comes from.
    message(type, text, place = '') {
        if (NOT_LOADED.test(text) && URL.canParse(place)) {
            const file = new URL(place).pathname;
            if (file === '/favicon.ico') return; // The browser asks for it by itself when a page has no icon.
            text += ` (${file})`;
        }
        if (this.messages.length < MESSAGE_LIMIT) {
            this.messages.push({ time: Date.now(), text });
        } else {
            this.messagesDropped++;
        }
        if (WARNING.test(text) && !SEVERE.test(text)) {
            count(this.#warnings, text);
            if (!this.total) this.#before = text;
        } else if (!DETAIL.test(text) && (type === 'error' || SEVERE.test(text) || ERROR.test(text))) {
            this.add(text);
        }
    }

    add(text) {
        this.total++;
        count(this.#errors, text);
    }

    errors() {
        return list(this.#errors);
    }

    warnings() {
        return list(this.#warnings);
    }

    summary() {
        const errors = this.errors();
        return `The page reported ${errors.length > 1 ? `${errors.length} different errors, first` : 'an error'}: ${line(errors[0].text)}`
            + (this.#before ? ` (before it: ${line(this.#before)})` : '');
    }
}
