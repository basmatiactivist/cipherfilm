// The small stores the app keeps in module state (settings, lists, progress): who listens, and the hook that reads
// them in a screen. A store keeps its own value and calls emit() after it changed it.
import { useSyncExternalStore } from "react";

export interface Emitter {
  /** Adds a listener; the function returned removes it. */
  subscribe(f: () => void): () => void;
  /** Tells every listener that the store changed. */
  emit(): void;
  /** Reads the store in a component, rendering again when it changes; `get` returns the current snapshot. */
  use<T>(get: () => T): T;
}

export function emitter(): Emitter {
  const subs = new Set<() => void>();
  const subscribe = (f: () => void) => { subs.add(f); return () => { subs.delete(f); }; };
  return {
    subscribe,
    emit: () => subs.forEach((f) => f()),
    use: <T,>(get: () => T): T => useSyncExternalStore(subscribe, get),
  };
}

/** A store of one value: set() replaces it and tells the listeners. */
export interface Signal<T> extends Omit<Emitter, "use"> {
  get(): T;
  set(v: T): void;
  use(): T;
}

export function signal<T>(initial: T): Signal<T> {
  let value = initial;
  const l = emitter();
  const get = () => value;
  return {
    get,
    set(v: T) { value = v; l.emit(); },
    subscribe: l.subscribe,
    emit: l.emit,
    use: () => l.use(get),
  };
}
