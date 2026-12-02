import type { Sequelize } from "sequelize";
import { describe, expect, it, vi } from "vitest";
import {
  SECURITY_ALERT_KEYS,
  SecurityAlertPolicy,
} from "#src/Domain/Activity/SecurityAlertPolicy.js";
import {
  BUG_SYNC_INTERVAL_KEY,
  bugSyncIntervalMsOf,
  isAcceptedBugSyncInterval,
  isAcceptedRejectedBugRetention,
  REJECTED_BUG_RETENTION_KEY,
  rejectedBugRetentionDaysOf,
} from "#src/Domain/Bug/Entity/BugSchedule.js";
import {
  HEALTH_CHECK_INTERVAL_BOUNDS,
  HEALTH_CHECK_INTERVAL_KEY,
  healthCheckIntervalMsOf,
} from "#src/Domain/MicroService/Entity/HealthCheckInterval.js";
import {
  SERVICE_ALERT_KEYS,
  ServiceAlertPolicy,
} from "#src/Domain/MicroService/Entity/ServiceAlertPolicy.js";
import { AccountLockoutPolicy } from "#src/Domain/User/Entity/AccountLockoutPolicy.js";
import { ACCOUNT_LOCKOUT_KEYS } from "#src/Domain/User/Service/AccountLockoutService.js";
import { BASELINE_TABLES, baseline } from "./0001-baseline.js";
import {
  ACCOUNT_LOCKOUT_ROWS,
  accountLockoutKeys,
} from "./0002-account-lockout-keys.js";
import {
  SECURITY_ALERT_ROWS,
  securityAlertKeys,
} from "./0010-security-alert-keys.js";
import {
  BUG_SCHEDULE_ROWS,
  bugScheduleKeys,
} from "./0011-bug-schedule-keys.js";
import {
  BUG_ISSUE_INDEX,
  bugIssueUniqueIndex,
} from "./0013-bug-issue-unique-index.js";
import {
  HEALTH_CHECK_INTERVAL_ROWS,
  healthCheckIntervalKey,
} from "./0022-health-check-interval-key.js";
import {
  HEALTH_CHECK_INTERVAL_CATEGORY_KEY,
  healthCheckIntervalCategory,
} from "./0023-health-check-interval-category.js";
import {
  SERVICE_ALERT_ROWS,
  serviceAlertKeys,
} from "./0024-service-alert-keys.js";
import { VISIT_DAY_INDEX, visitDayIndex } from "./0031-visit-day-index.js";
import {
  NEW_DEVICE_SCOPE_ROW,
  RETIRED_OFF_HOURS_KEYS,
} from "./0033-known-devices.js";
import {
  ADMIN_MIGRATIONS,
  createMigrator,
  waitForDatabase,
} from "./Migrator.js";

// Records every statement; tables listed in `existing` are reported present
function fakeSequelize(existing: string[]) {
  const statements: string[] = [];
  const query = vi.fn(
    async (sql: string, options?: { replacements?: { name?: string } }) => {
      if (sql.includes("to_regclass")) {
        const name = options?.replacements?.name ?? "";
        return [{ exists: existing.some((t) => name === `"custom"."${t}"`) }];
      }
      statements.push(sql);
      return [];
    },
  );
  const sequelize = {
    query,
    transaction: async (work: (t: object) => Promise<void>) => work({}),
  } as unknown as Sequelize;
  return { sequelize, statements };
}

const runBaseline = (sequelize: Sequelize) =>
  baseline.up({
    name: baseline.name,
    context: { sequelize, schema: "custom" },
  });

describe("baseline migration", () => {
  it("covers the nine module tables, shared tables excluded", () => {
    expect(BASELINE_TABLES.map((t) => t.name)).toEqual([
      "bugs",
      "bug_attachments",
      "bug_status_logs",
      "bug_notes",
      "configurations",
      "password_reset_tokens",
      "microservice_health_logs",
      "microservice_daily_stats",
      "microservice_audit_logs",
    ]);
  });

  it("sends no statement when every table already exists", async () => {
    const { sequelize, statements } = fakeSequelize(
      BASELINE_TABLES.map((t) => t.name),
    );

    await runBaseline(sequelize);

    expect(statements).toEqual([]);
  });

  it("creates only the missing tables, in the configured schema", async () => {
    const { sequelize, statements } = fakeSequelize(["bugs", "configurations"]);

    await runBaseline(sequelize);

    const created = statements
      .map((sql) => /CREATE TABLE "custom"\."(\w+)"/.exec(sql)?.[1])
      .filter(Boolean);
    expect(created).toEqual([
      "bug_attachments",
      "bug_status_logs",
      "bug_notes",
      "password_reset_tokens",
      "microservice_health_logs",
      "microservice_daily_stats",
      "microservice_audit_logs",
    ]);
    expect(statements.join("\n")).not.toContain('"variamos"');
    expect(statements.join("\n")).not.toContain("enum_bugs_priority");
  });

  it("refuses to be reverted", async () => {
    const { sequelize } = fakeSequelize([]);

    await expect(
      baseline.down?.({
        name: baseline.name,
        context: { sequelize, schema: "custom" },
      }),
    ).rejects.toThrow("The baseline migration cannot be reverted.");
  });
});

describe("account lockout keys migration", () => {
  it("adds the keys the code reads, with its defaults", () => {
    const { maxAttempts, durationMinutes } = AccountLockoutPolicy.DEFAULT;

    expect(
      ACCOUNT_LOCKOUT_ROWS.map(({ key, value }) => ({ key, value })),
    ).toEqual([
      { key: ACCOUNT_LOCKOUT_KEYS.maxAttempts, value: maxAttempts },
      { key: ACCOUNT_LOCKOUT_KEYS.durationMinutes, value: durationMinutes },
    ]);
  });

  it("never overwrites a key, in the configured schema", async () => {
    const { sequelize, statements } = fakeSequelize([]);

    await accountLockoutKeys.up({
      name: accountLockoutKeys.name,
      context: { sequelize, schema: "custom" },
    });

    expect(statements).toHaveLength(2);
    for (const sql of statements) {
      expect(sql).toContain('INSERT INTO "custom"."configurations"');
      expect(sql).toContain('ON CONFLICT ("key") DO NOTHING');
    }
  });

  it("refuses to be reverted", async () => {
    const { sequelize } = fakeSequelize([]);

    await expect(
      accountLockoutKeys.down?.({
        name: accountLockoutKeys.name,
        context: { sequelize, schema: "custom" },
      }),
    ).rejects.toThrow("cannot be reverted");
  });
});

describe("security alert keys migration", () => {
  it("adds every key the code reads, with its defaults, with 0033", () => {
    // 0033 removed the off-hours keys of 0010 and added the new-device scope
    const rows = [
      ...SECURITY_ALERT_ROWS.filter(
        ({ key }) =>
          !(RETIRED_OFF_HOURS_KEYS as readonly string[]).includes(key),
      ),
      NEW_DEVICE_SCOPE_ROW,
    ];
    const policy = SecurityAlertPolicy.fromConfiguration(
      Object.fromEntries(
        Object.entries(SECURITY_ALERT_KEYS).map(([name, key]) => [
          name,
          rows.find((row) => row.key === key)?.value,
        ]),
      ),
    );

    expect(
      rows.map(({ key }) => key).sort((a, b) => a.localeCompare(b)),
    ).toEqual(
      Object.values(SECURITY_ALERT_KEYS).sort((a, b) => a.localeCompare(b)),
    );
    expect(policy).toEqual(SecurityAlertPolicy.DEFAULT);
  });

  it("never overwrites a key, in the configured schema", async () => {
    const { sequelize, statements } = fakeSequelize([]);

    await securityAlertKeys.up({
      name: securityAlertKeys.name,
      context: { sequelize, schema: "custom" },
    });

    expect(statements).toHaveLength(SECURITY_ALERT_ROWS.length);
    for (const sql of statements) {
      expect(sql).toContain('INSERT INTO "custom"."configurations"');
      expect(sql).toContain('ON CONFLICT ("key") DO NOTHING');
    }
  });

  it("refuses to be reverted", async () => {
    const { sequelize } = fakeSequelize([]);

    await expect(
      securityAlertKeys.down?.({
        name: securityAlertKeys.name,
        context: { sequelize, schema: "custom" },
      }),
    ).rejects.toThrow("cannot be reverted");
  });
});

describe("bug schedule keys migration", () => {
  it("adds both keys the code reads, with their defaults", () => {
    const seededValue = (key: string) =>
      BUG_SCHEDULE_ROWS.find((row) => row.key === key)?.value;

    expect(
      BUG_SCHEDULE_ROWS.map(({ key }) => key).sort((a, b) =>
        a.localeCompare(b),
      ),
    ).toEqual(
      [BUG_SYNC_INTERVAL_KEY, REJECTED_BUG_RETENTION_KEY].sort((a, b) =>
        a.localeCompare(b),
      ),
    );
    expect(bugSyncIntervalMsOf(seededValue(BUG_SYNC_INTERVAL_KEY))).toBe(
      bugSyncIntervalMsOf(undefined),
    );
    expect(isAcceptedBugSyncInterval(seededValue(BUG_SYNC_INTERVAL_KEY))).toBe(
      true,
    );
    expect(
      rejectedBugRetentionDaysOf(seededValue(REJECTED_BUG_RETENTION_KEY)),
    ).toBe(rejectedBugRetentionDaysOf(undefined));
    expect(
      isAcceptedRejectedBugRetention(seededValue(REJECTED_BUG_RETENTION_KEY)),
    ).toBe(true);
  });

  it("never overwrites a key, in the configured schema", async () => {
    const { sequelize, statements } = fakeSequelize([]);

    await bugScheduleKeys.up({
      name: bugScheduleKeys.name,
      context: { sequelize, schema: "custom" },
    });

    expect(statements).toHaveLength(BUG_SCHEDULE_ROWS.length);
    for (const sql of statements) {
      expect(sql).toContain('INSERT INTO "custom"."configurations"');
      expect(sql).toContain('ON CONFLICT ("key") DO NOTHING');
    }
  });

  it("refuses to be reverted", async () => {
    const { sequelize } = fakeSequelize([]);

    await expect(
      bugScheduleKeys.down?.({
        name: bugScheduleKeys.name,
        context: { sequelize, schema: "custom" },
      }),
    ).rejects.toThrow("cannot be reverted");
  });
});

// Checked on PostgreSQL by Migrator.integration.test.ts
describe("bug issue unique index migration", () => {
  it("adds the index in the configured schema, and removes it when reverted", async () => {
    const { sequelize, statements } = fakeSequelize([]);
    const params = {
      name: bugIssueUniqueIndex.name,
      context: { sequelize, schema: "custom" },
    };

    await bugIssueUniqueIndex.up(params);
    await bugIssueUniqueIndex.down?.(params);

    expect(statements[0]).toContain(
      `CREATE UNIQUE INDEX IF NOT EXISTS "${BUG_ISSUE_INDEX}"`,
    );
    expect(statements[0]).toContain('ON "custom"."bugs"');
    expect(statements[1]).toBe(
      `DROP INDEX IF EXISTS "custom"."${BUG_ISSUE_INDEX}"`,
    );
  });
});

// Checked on PostgreSQL by Migrator.integration.test.ts
describe("visit day index migration", () => {
  it("indexes the day of the visits when the schema holds them, and removes it when reverted", async () => {
    // Not fakeSequelize: it takes any to_regclass for a probe of its own
    const query = vi.fn().mockResolvedValue([]);
    const sequelize = { query } as unknown as Sequelize;
    const params = {
      name: visitDayIndex.name,
      context: { sequelize, schema: "custom" },
    };

    await visitDayIndex.up(params);
    await visitDayIndex.down?.(params);
    const statements = query.mock.calls.map(([sql]) => String(sql));

    expect(statements[0]).toContain(`IF to_regclass('"custom".page_visit')`);
    expect(statements[0]).toContain(
      `CREATE INDEX IF NOT EXISTS "${VISIT_DAY_INDEX}"`,
    );
    expect(statements[0]).toContain('ON "custom".page_visit (visit_date)');
    expect(statements[1]).toBe(
      `DROP INDEX IF EXISTS "custom"."${VISIT_DAY_INDEX}"`,
    );
  });
});

describe("health check interval key migration", () => {
  it("adds the key the collector follows, with its 30 s default", () => {
    expect(HEALTH_CHECK_INTERVAL_ROWS.map(({ key }) => key)).toEqual([
      HEALTH_CHECK_INTERVAL_KEY,
    ]);
    const value = HEALTH_CHECK_INTERVAL_ROWS[0]?.value ?? 0;
    expect(healthCheckIntervalMsOf(value)).toBe(30_000);
    expect(value).toBeGreaterThanOrEqual(HEALTH_CHECK_INTERVAL_BOUNDS.min);
    expect(value).toBeLessThanOrEqual(HEALTH_CHECK_INTERVAL_BOUNDS.max);
  });

  it("never overwrites the key, in the configured schema", async () => {
    const { sequelize, statements } = fakeSequelize([]);

    await healthCheckIntervalKey.up({
      name: healthCheckIntervalKey.name,
      context: { sequelize, schema: "custom" },
    });

    expect(statements).toHaveLength(1);
    expect(statements[0]).toContain('INSERT INTO "custom"."configurations"');
    expect(statements[0]).toContain('ON CONFLICT ("key") DO NOTHING');
  });

  it("refuses to be reverted", async () => {
    const { sequelize } = fakeSequelize([]);

    await expect(
      healthCheckIntervalKey.down?.({
        name: healthCheckIntervalKey.name,
        context: { sequelize, schema: "custom" },
      }),
    ).rejects.toThrow("cannot be reverted");
  });
});

describe("health check interval category migration", () => {
  // Records each statement with its replacements; reports one moved row
  function recordingSequelize() {
    const calls: { sql: string; replacements: unknown }[] = [];
    const query = vi.fn(
      async (sql: string, options?: { replacements?: unknown }) => {
        calls.push({ sql, replacements: options?.replacements });
        return [undefined, 1];
      },
    );
    return { sequelize: { query } as unknown as Sequelize, calls };
  }

  it("moves the interval key, still under general, to monitoring", async () => {
    const { sequelize, calls } = recordingSequelize();

    await healthCheckIntervalCategory.up({
      name: healthCheckIntervalCategory.name,
      context: { sequelize, schema: "custom" },
    });

    expect(HEALTH_CHECK_INTERVAL_CATEGORY_KEY).toBe(HEALTH_CHECK_INTERVAL_KEY);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.sql).toContain('UPDATE "custom"."configurations"');
    expect(calls[0]?.sql).toContain('"category" = :from');
    expect(calls[0]?.sql).not.toContain('"value"');
    expect(calls[0]?.replacements).toEqual({
      key: HEALTH_CHECK_INTERVAL_KEY,
      from: "general",
      to: "monitoring",
    });
  });

  it("moves it back to general when reverted", async () => {
    const { sequelize, calls } = recordingSequelize();

    await healthCheckIntervalCategory.down?.({
      name: healthCheckIntervalCategory.name,
      context: { sequelize, schema: "custom" },
    });

    expect(calls[0]?.replacements).toEqual({
      key: HEALTH_CHECK_INTERVAL_KEY,
      from: "monitoring",
      to: "general",
    });
  });
});

describe("service alert keys migration", () => {
  it("adds the keys under monitoring, with no address so that no alert is sent", async () => {
    const calls: { sql: string; replacements: unknown }[] = [];
    const query = vi.fn(
      async (sql: string, options?: { replacements?: unknown }) => {
        calls.push({ sql, replacements: options?.replacements });
        return [];
      },
    );
    const sequelize = {
      query,
      transaction: async (work: (t: object) => Promise<void>) => work({}),
    } as unknown as Sequelize;

    await serviceAlertKeys.up({
      name: serviceAlertKeys.name,
      context: { sequelize, schema: "custom" },
    });

    expect(SERVICE_ALERT_ROWS.map((row) => row.key)).toEqual([
      SERVICE_ALERT_KEYS.recipients,
      SERVICE_ALERT_KEYS.failuresBeforeAlert,
    ]);
    expect(calls).toHaveLength(SERVICE_ALERT_ROWS.length);
    for (const call of calls) {
      expect(call.sql).toContain('INSERT INTO "custom"."configurations"');
      expect(call.sql).toContain('ON CONFLICT ("key") DO NOTHING');
      expect(call.replacements).toMatchObject({ category: "monitoring" });
    }
    expect(calls[0]?.replacements).toMatchObject({ value: '""' });
    expect(calls[1]?.replacements).toMatchObject({ value: "3" });
    // The values added are those the code takes when nothing is set
    expect(
      ServiceAlertPolicy.fromConfiguration({
        recipients: SERVICE_ALERT_ROWS[0]?.value,
        failuresBeforeAlert: SERVICE_ALERT_ROWS[1]?.value,
      }),
    ).toEqual(ServiceAlertPolicy.DEFAULT);
  });

  it("refuses to be reverted", async () => {
    const { sequelize } = fakeSequelize([]);

    await expect(
      serviceAlertKeys.down?.({
        name: serviceAlertKeys.name,
        context: { sequelize, schema: "custom" },
      }),
    ).rejects.toThrow("cannot be reverted");
  });
});

describe("createMigrator", () => {
  it.each(["", "  "])("refuses an empty schema (%j)", (schema) => {
    const { sequelize } = fakeSequelize([]);

    expect(() => createMigrator(sequelize, schema)).toThrow(
      "DB_SCHEMA is empty",
    );
  });

  it("lists the migrations in order, the baseline first", () => {
    expect(ADMIN_MIGRATIONS.map((m) => m.name)).toEqual([
      "0001-baseline",
      "0002-account-lockout-keys",
      "0003-user-mfa",
      "0004-mfa-trusted-devices",
      "0005-admin-activity-logs",
      "0006-admin-access-logs",
      "0007-bug-assignees",
      "0008-bug-severity-component",
      "0009-health-log-indexes",
      "0010-security-alert-keys",
      "0011-bug-schedule-keys",
      "0012-laboratory-access-permission",
      "0013-bug-issue-unique-index",
      "0014-permission-name-format",
      "0015-versioned-functions",
      "0016-absolute-instants",
      "0017-google-identity",
      "0018-usage-metrics",
      "0019-scheduled-configuration-changes",
      "0020-user-preferences",
      "0021-user-display-preferences",
      "0022-health-check-interval-key",
      "0023-health-check-interval-category",
      "0024-service-alert-keys",
      "0025-visit-history",
      "0026-usage-overview",
      "0027-account-creation-day",
      "0028-sign-ins-by-hour",
      "0029-configuration-create-permission",
      "0030-visits-by-hour",
      "0031-visit-day-index",
      "0032-anonymous-visits",
      "0033-known-devices",
      "0034-bug-original-report",
      "0035-protected-roles",
      "0036-bug-note-kind",
      "0037-guest-secret",
      "0038-yearly-visits-country-code",
    ]);
  });
});

describe("waitForDatabase", () => {
  it("retries until the database answers", async () => {
    const authenticate = vi
      .fn()
      .mockRejectedValueOnce(new Error("ECONNREFUSED"))
      .mockResolvedValueOnce(undefined);

    await waitForDatabase({ authenticate } as unknown as Sequelize, 3, 0);

    expect(authenticate).toHaveBeenCalledTimes(2);
  });

  it("gives up after the last attempt", async () => {
    const authenticate = vi.fn().mockRejectedValue(new Error("ECONNREFUSED"));

    await expect(
      waitForDatabase({ authenticate } as unknown as Sequelize, 3, 0),
    ).rejects.toThrow("ECONNREFUSED");
    expect(authenticate).toHaveBeenCalledTimes(3);
  });
});
