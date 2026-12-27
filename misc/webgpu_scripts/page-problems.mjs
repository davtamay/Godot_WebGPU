// What a page reported while a route was played, for capture-startup.mjs.
//
// A game can report the same error in every frame, so equal ones are counted, not kept. What
// goes wrong first usually causes the rest: it is the one the summary names.
const DIFFERENT_LIMIT = 200, MESSAGE_LIMIT = 5000, SUMMARY_LENGTH = 500;
const PROBLEM = /GPUValidationError|Invalid CommandBuffer|device was lost|SCRIPT ERROR|^ERROR:/;

export class PageProblems {
    messages = [];
    messagesDropped = 0;
    total = 0;
    #counts = new Map();

    message(type, text) {
        if (this.messages.length < MESSAGE_LIMIT) {
            this.messages.push({ time: Date.now(), text });
        } else {
            this.messagesDropped++;
        }
        if (type === 'error' || PROBLEM.test(text)) this.add(text);
    }

    add(text) {
        this.total++;
        if (this.#counts.has(text) || this.#counts.size < DIFFERENT_LIMIT) this.#counts.set(text, (this.#counts.get(text) ?? 0) + 1);
    }

    list() {
        return [...this.#counts].map(([text, count]) => ({ text, count }));
    }

    // Godot writes the place of an error as a message of its own, "   at: ...".
    summary() {
        const problems = this.list().filter(({ text }) => !/^\s+at: /.test(text));
        const first = (problems[0] ?? this.list()[0]).text.replace(/\s+/g, ' ').trim().slice(0, SUMMARY_LENGTH);
        return `The page reported ${problems.length > 1 ? `${problems.length} different errors, first` : 'an error'}: ${first}`;
    }
}
