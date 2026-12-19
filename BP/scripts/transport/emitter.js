export class Emitter {
    constructor() {
        this.handlers = new Map();
    }
    on(event, handler) {
        let set = this.handlers.get(event);
        if (!set) {
            set = new Set();
            this.handlers.set(event, set);
        }
        set.add(handler);
    }
    off(event, handler) {
        if (!handler) {
            this.handlers.delete(event);
            return;
        }
        const set = this.handlers.get(event);
        set?.delete(handler);
        if (set?.size === 0)
            this.handlers.delete(event);
    }
    emitLocal(event, data) {
        const set = this.handlers.get(event);
        if (!set)
            return;
        for (const handler of set) {
            try {
                handler(data);
            }
            catch (error) {
                console.warn(`[sculwave] handler '${event}' failed: ${error}`);
            }
        }
    }
}
//# sourceMappingURL=emitter.js.map