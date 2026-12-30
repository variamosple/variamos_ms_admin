/**
 * Serializes asynchronous work per key in process memory without holding any
 * database transaction or row lock across external network calls.
 */
export class KeyedLock {
  private readonly tails = new Map<string, Promise<void>>();

  public async run<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    let release: (() => void) | undefined;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    this.tails.set(key, tail);
    await previous;
    try {
      return await work();
    } finally {
      release?.();
      if (this.tails.get(key) === tail) {
        this.tails.delete(key);
      }
    }
  }
}
