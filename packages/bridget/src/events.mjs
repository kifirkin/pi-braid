/**
 * In-process pub/sub bus feeding SSE clients and test observers.
 */
export class EventBus {
  constructor() {
    this.subscribers = new Set();
    this.history = [];
    this.historyLimit = 2000;
  }

  subscribe(listener) {
    this.subscribers.add(listener);
    return () => this.subscribers.delete(listener);
  }

  emit(type, payload = {}) {
    const event = { type, ts: Date.now(), ...payload };
    this.history.push(event);
    if (this.history.length > this.historyLimit)
      this.history.splice(0, this.history.length - this.historyLimit);
    for (const listener of [...this.subscribers]) {
      try {
        listener(event);
      } catch {
        // A subscriber failure must never break the daemon event flow.
      }
    }
    return event;
  }
}
