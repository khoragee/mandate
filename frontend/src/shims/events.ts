// Minimal browser EventEmitter for the stream code some MeshJS hashing
// dependencies pull in (readable-stream / cipher-base).
type Listener = (...args: unknown[]) => void;

export class EventEmitter {
  private _events: Map<string | symbol, Listener[]> = new Map();
  static defaultMaxListeners = 10;

  on(name: string | symbol, fn: Listener): this {
    this._events.set(name, [...(this._events.get(name) ?? []), fn]);
    return this;
  }
  addListener(name: string | symbol, fn: Listener): this {
    return this.on(name, fn);
  }
  prependListener(name: string | symbol, fn: Listener): this {
    this._events.set(name, [fn, ...(this._events.get(name) ?? [])]);
    return this;
  }
  once(name: string | symbol, fn: Listener): this {
    const wrapped: Listener = (...args) => {
      this.removeListener(name, wrapped);
      fn(...args);
    };
    return this.on(name, wrapped);
  }
  removeListener(name: string | symbol, fn: Listener): this {
    this._events.set(name, (this._events.get(name) ?? []).filter((l) => l !== fn));
    return this;
  }
  off(name: string | symbol, fn: Listener): this {
    return this.removeListener(name, fn);
  }
  removeAllListeners(name?: string | symbol): this {
    if (name === undefined) this._events.clear();
    else this._events.delete(name);
    return this;
  }
  emit(name: string | symbol, ...args: unknown[]): boolean {
    const listeners = this._events.get(name) ?? [];
    for (const l of [...listeners]) l.apply(this, args);
    return listeners.length > 0;
  }
  listeners(name: string | symbol): Listener[] {
    return [...(this._events.get(name) ?? [])];
  }
  listenerCount(name: string | symbol): number {
    return this._events.get(name)?.length ?? 0;
  }
  setMaxListeners(): this {
    return this;
  }
}

export default EventEmitter;
