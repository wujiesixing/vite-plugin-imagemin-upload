export class ConcurrencyPool {
  private readonly limit: number;
  private active = 0;
  private readonly queue: Array<() => void> = [];

  constructor(limit: number) {
    this.limit = Math.max(1, Math.floor(limit) || 1);
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.active < this.limit) {
      this.active++;
    } else {
      await new Promise<void>((resolve) => {
        this.queue.push(resolve);
      });
    }

    try {
      return await task();
    } finally {
      // Transfer the slot directly so a new arrival cannot steal it.
      const next = this.queue.shift();
      if (next) next();
      else this.active--;
    }
  }
}

/** Drain siblings before closing clients or saving a partially successful build. */
export async function drain<T>(tasks: Promise<T>[]): Promise<T[]> {
  const settled = await Promise.allSettled(tasks);
  return settled.map((item) => {
    if (item.status === "rejected") throw item.reason;
    return item.value;
  });
}

export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  async function run() {
    while (cursor < items.length) {
      const index = cursor++;
      try {
        results[index] = await worker(items[index], index);
      } catch (error) {
        cursor = items.length;
        throw error;
      }
    }
  }
  const count = Math.min(items.length, Math.max(1, Math.floor(limit) || 1));
  await drain(Array.from({ length: count }, run));
  return results;
}

export interface RetryOptions {
  retries: number;
  baseDelayMs?: number;
  shouldRetry?: (error: unknown) => boolean;
}

export async function withRetry<T>(fn: () => Promise<T>, options: RetryOptions): Promise<T> {
  const { retries, baseDelayMs = 200, shouldRetry } = options;
  let attempt = 0;

  while (true) {
    try {
      return await fn();
    } catch (error) {
      if (attempt >= retries || (shouldRetry && !shouldRetry(error))) {
        throw error;
      }
      attempt += 1;
      const delay = baseDelayMs * Math.pow(2, attempt - 1);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}
