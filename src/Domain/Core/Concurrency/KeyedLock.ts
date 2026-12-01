/**
 * Runs the works of one key one after the other, those of other keys freely.
 * In this process only: it holds no database connection while a work waits
 * on GitHub, and the admin service runs as one instance.
 */
export class KeyedLock {
  private readonly tails = new Map<string, Promise<unknown>>();

  /** The number of keys with a work running or waiting. */
  public get size(): number {
    return this.tails.size;
  }

  public async run<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    // A failed work does not stop the next one
    const current = previous.then(work, work);
    const tail = current.then(
      () => undefined,
      () => undefined,
    );
    this.tails.set(key, tail);
    try {
      return await current;
    } finally {
      // The last work of the key leaves no entry behind
      if (this.tails.get(key) === tail) this.tails.delete(key);
    }
  }
}
