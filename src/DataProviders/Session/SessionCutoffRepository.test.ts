import type { Sequelize, Transaction } from "sequelize";
import { describe, expect, it, vi } from "vitest";
import { scopeOf } from "../transactionOf.js";
import { SessionCutoffRepositoryImpl } from "./SessionCutoffRepository.js";

const makeSequelize = (rows: Array<{ cutoff: number } | undefined>) => {
  let index = 0;
  const query = vi.fn(async () => {
    const next = rows[Math.min(index, rows.length - 1)];
    index += 1;
    return next ? [next] : [];
  });
  return { query } as unknown as Sequelize & {
    query: ReturnType<typeof vi.fn>;
  };
};

describe("SessionCutoffRepositoryImpl cache", () => {
  it("caches cutoffOf within TTL and refreshes after expiration", async () => {
    let now = 10_000;
    const sequelize = makeSequelize([{ cutoff: 100 }, { cutoff: 200 }]);
    const repository = new SessionCutoffRepositoryImpl(sequelize, "variamos", {
      cacheTtlMs: 5_000,
      now: () => now,
    });

    expect(await repository.cutoffOf("user-1")).toBe(100);
    now += 4_999;
    expect(await repository.cutoffOf("user-1")).toBe(100);
    expect(sequelize.query).toHaveBeenCalledTimes(1);

    now += 1;
    expect(await repository.cutoffOf("user-1")).toBe(200);
    expect(sequelize.query).toHaveBeenCalledTimes(2);
  });

  it("caches null cutoffs and invalidates immediately on cutAll", async () => {
    const now = 10_000;
    const sequelize = {
      query: vi
        .fn()
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce([{ cutoff: 500 }]),
    } as unknown as Sequelize & { query: ReturnType<typeof vi.fn> };
    const repository = new SessionCutoffRepositoryImpl(sequelize, "variamos", {
      cacheTtlMs: 5_000,
      now: () => now,
    });

    expect(await repository.cutoffOf("user-1")).toBeNull();
    expect(await repository.cutoffOf("user-1")).toBeNull();
    expect(sequelize.query).toHaveBeenCalledTimes(1);

    await repository.cutAll("user-1", 500);
    expect(await repository.cutoffOf("user-1")).toBe(500);
    expect(sequelize.query).toHaveBeenCalledTimes(3);
  });

  it("re-invalidates after transaction commit in case a concurrent read populated the cache", async () => {
    let afterCommitHook: (() => void) | undefined;
    const transaction = {
      afterCommit: vi.fn((hook: () => void) => {
        afterCommitHook = hook;
      }),
    } as unknown as Transaction;
    const sequelize = {
      query: vi
        .fn()
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ cutoff: 700 }]),
    } as unknown as Sequelize & { query: ReturnType<typeof vi.fn> };
    const repository = new SessionCutoffRepositoryImpl(sequelize, "variamos", {
      cacheTtlMs: 5_000,
      now: () => 10_000,
    });

    await repository.cutAll("user-1", 700, scopeOf(transaction));
    // Simulate a concurrent reader caching the pre-commit null before COMMIT finishes
    expect(await repository.cutoffOf("user-1")).toBeNull();
    afterCommitHook?.();

    expect(await repository.cutoffOf("user-1")).toBe(700);
    expect(sequelize.query).toHaveBeenCalledTimes(3);
  });

  it("evicts expired and oldest entries to stay within maxCacheEntries", async () => {
    let now = 10_000;
    const sequelize = {
      query: vi.fn(async () => [{ cutoff: 100 }]),
    } as unknown as Sequelize & { query: ReturnType<typeof vi.fn> };
    const repository = new SessionCutoffRepositoryImpl(sequelize, "variamos", {
      cacheTtlMs: 5_000,
      maxCacheEntries: 2,
      now: () => now,
    });

    await repository.cutoffOf("u1");
    now += 1_000;
    await repository.cutoffOf("u2");
    now += 1_000;
    // Exceeds cap (2): u1 is evicted as the oldest entry
    await repository.cutoffOf("u3");
    expect(sequelize.query).toHaveBeenCalledTimes(3);

    // u2 and u3 remain cached
    await repository.cutoffOf("u2");
    await repository.cutoffOf("u3");
    expect(sequelize.query).toHaveBeenCalledTimes(3);

    // u1 was evicted and requires a fresh query
    await repository.cutoffOf("u1");
    expect(sequelize.query).toHaveBeenCalledTimes(4);
  });

  it("never caches database errors so reads keep failing closed", async () => {
    const sequelize = {
      query: vi
        .fn()
        .mockRejectedValueOnce(new Error("db unavailable"))
        .mockResolvedValueOnce([{ cutoff: 300 }]),
    } as unknown as Sequelize & { query: ReturnType<typeof vi.fn> };
    const repository = new SessionCutoffRepositoryImpl(sequelize, "variamos", {
      cacheTtlMs: 5_000,
      now: () => 10_000,
    });

    await expect(repository.cutoffOf("user-1")).rejects.toThrow(
      "db unavailable",
    );
    expect(await repository.cutoffOf("user-1")).toBe(300);
    expect(sequelize.query).toHaveBeenCalledTimes(2);
  });
});
