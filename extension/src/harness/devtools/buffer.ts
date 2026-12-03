import { FRAME_PREFIX } from "./frame";

/** Ring buffer: keeps the last `max` items. */
export class RingBuffer<T> {
  private items: T[] = [];

  constructor(private readonly max: number) {}

  push(item: T): void {
    this.items.push(item);
    if (this.items.length > this.max) this.items.shift();
  }

  values(): readonly T[] {
    return this.items;
  }

  last(): T | undefined {
    return this.items[this.items.length - 1];
  }

  clear(): void {
    this.items = [];
  }
}

/** Generates short, increasing ids per kind (r1, r2…), unique per frame. */
export function idGenerator(kind: string) {
  const prefix = `${FRAME_PREFIX}${kind}`;
  let next = 1;
  const make = () => `${prefix}${next++}`;
  /** Sequence number of a generated id (r12 → 12). */
  make.seq = (id: string) => Number(id.slice(prefix.length)) || 0;
  make.current = () => next - 1;
  return make;
}
