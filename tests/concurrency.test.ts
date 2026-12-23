import { describe, expect, it } from "vitest";

import { ConcurrencyPool, mapWithConcurrency, withRetry } from "../src/concurrency";

describe("concurrency", () => {
  it("strictly enforces the concurrency limit", async () => {
    const pool = new ConcurrencyPool(3);
    let active = 0;
    let peak = 0;

    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        pool.run(async () => {
          active += 1;
          peak = Math.max(peak, active);
          await new Promise((r) => setTimeout(r, 15));
          active -= 1;
          return i * 2;
        }),
      ),
    );

    expect(peak).toBeLessThanOrEqual(3);
    expect(peak).toBe(3);
    expect(results).toEqual(Array.from({ length: 12 }, (_, i) => i * 2));
  });

  it("preserves result order in mapWithConcurrency", async () => {
    const items = [30, 10, 20, 5, 15];
    const out = await mapWithConcurrency(items, 2, async (delay, idx) => {
      await new Promise((r) => setTimeout(r, delay));
      return `${idx}:${delay}`;
    });

    expect(out).toEqual(["0:30", "1:10", "2:20", "3:5", "4:15"]);
  });

  it("stops taking work on error and drains other active workers", async () => {
    const events: number[] = [];
    await expect(
      mapWithConcurrency([0, 1, 2, 3], 2, async (item) => {
        events.push(item);
        if (item === 0) throw new Error("stop");
        await new Promise<void>((resolve) => setImmediate(resolve));
        events.push(10 + item);
      }),
    ).rejects.toThrow("stop");
    expect(events).toEqual([0, 1, 11]);
  });

  it("retries transient errors and stops when shouldRetry returns false", async () => {
    let attempts = 0;
    const value = await withRetry(
      async () => {
        attempts += 1;
        if (attempts < 3) throw new Error("transient");
        return "ok";
      },
      { retries: 3, baseDelayMs: 5 },
    );
    expect(value).toBe("ok");
    expect(attempts).toBe(3);

    let fatalAttempts = 0;
    await expect(
      withRetry(
        async () => {
          fatalAttempts += 1;
          throw new Error("fatal");
        },
        { retries: 3, baseDelayMs: 5, shouldRetry: () => false },
      ),
    ).rejects.toThrow("fatal");
    expect(fatalAttempts).toBe(1);
  });
});
