import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Sequelize } from "sequelize";
import { describe, expect, it, vi } from "vitest";
import { Country } from "#src/Domain/Countries/Entity/Country.js";
import { Permission } from "#src/Domain/Permission/Entity/Permission.js";
import { PERMISSION_NAME_PATTERN } from "./0014-permission-name-format.js";
import { versionedFunctions } from "./0015-versioned-functions.js";
import { usageMetrics } from "./0018-usage-metrics.js";
import { visitHistory } from "./0025-visit-history.js";
import { usageOverview } from "./0026-usage-overview.js";
import { accountCreationDay } from "./0027-account-creation-day.js";
import { signInsByHour } from "./0028-sign-ins-by-hour.js";
import { visitsByHour } from "./0030-visits-by-hour.js";
import { visitDayIndex } from "./0031-visit-day-index.js";
import { anonymousVisitsMigration } from "./0032-anonymous-visits.js";
import { COUNTRY_CODE3_PATTERN } from "./0047-country-code3-required.js";
import type { MigrationContext } from "./MigrationContext.js";
import { ADMIN_MIGRATIONS } from "./Migrator.js";

const DIR = import.meta.dirname;

const migrationFiles = readdirSync(DIR).filter(
  (name) => /^\d{4}-.*\.ts$/.test(name) && !/\.(test|spec)\.ts$/.test(name),
);

const withoutComments = (code: string): string =>
  code.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

describe("migration rules", () => {
  // EV-116: an instant is stored with its time zone. The baseline describes
  // the columns production had; 0016 converts them.
  it("creates no column without a time zone after the baseline", () => {
    const found = migrationFiles
      .filter((name) => !name.startsWith("0001-"))
      .filter((name) =>
        /\btimestamp\b(?!tz|\s+with time zone)/i.test(
          withoutComments(readFileSync(join(DIR, name), "utf8")),
        ),
      );
    expect(migrationFiles.length).toBeGreaterThanOrEqual(16);
    expect(found).toEqual([]);
  });

  // The database and the domain accept the same permission names
  it.each([
    "bugs::query",
    "admin::notifications::dispatch",
    "micro-services::update",
    "a::b::c::d",
    "bugs:update",
    "Bugs::update",
    "bugs::update ",
    "::update",
    "bugs::",
  ])("judges %j as the domain does", (name) => {
    let domain = true;
    try {
      new Permission(null, name);
    } catch {
      domain = false;
    }
    expect(new RegExp(PERMISSION_NAME_PATTERN).test(name)).toBe(domain);
  });

  // The database and the domain accept the same country code3
  it.each(["COL", "FRA", "col", "CO", "COLO", "C0L", " COL", ""])(
    "judges the code3 %j as the domain does",
    (code3) => {
      let domain = true;
      try {
        new Country({
          code: "CO",
          name: "Colombia",
          latitude: 4,
          longitude: -74,
          code3,
        });
      } catch {
        domain = false;
      }
      expect(new RegExp(COUNTRY_CODE3_PATTERN).test(code3)).toBe(domain);
    },
  );

  it.each([
    ["0015", versionedFunctions],
    ["0018", usageMetrics],
    ["0025", visitHistory],
    ["0026", usageOverview],
    ["0027", accountCreationDay],
    ["0028", signInsByHour],
    ["0030", visitsByHour],
    ["0031", visitDayIndex],
    ["0032", anonymousVisitsMigration],
  ])(
    "writes the functions of %s only into a plain schema name",
    async (_name, migration) => {
      const sequelize = { transaction: vi.fn(), query: vi.fn() };
      const context = {
        sequelize: sequelize as unknown as Sequelize,
        schema: 'variamos"; DROP',
      } satisfies MigrationContext;

      await expect(migration.up({ context, name: "x" })).rejects.toThrow(
        "not a plain name",
      );
      expect(sequelize.transaction).not.toHaveBeenCalled();
    },
  );

  it.each([
    "0015-versioned-functions.ts",
    "0018-usage-metrics.ts",
    "0025-visit-history.ts",
    "0026-usage-overview.ts",
    "0027-account-creation-day.ts",
    "0028-sign-ins-by-hour.ts",
    "0030-visits-by-hour.ts",
    "0031-visit-day-index.ts",
    "0032-anonymous-visits.ts",
    "0038-yearly-visits-country-code.ts",
  ])("names no schema of its own in the functions of %s", (file) => {
    const code = readFileSync(join(DIR, file), "utf8");
    expect(code).not.toContain("variamos.");
  });

  // Nothing runs a rollback: a reverse step is never run, so never tested,
  // and some lost data (EV-148, INF-18). Going back is a new migration.
  // A migration without a down step cannot be reverted either
  it.each(
    ADMIN_MIGRATIONS.filter((migration) => migration.down).map(
      (migration) => [migration.name, migration] as const,
    ),
  )("refuses to revert %s", async (name, migration) => {
    const query = vi.fn();
    const context = {
      sequelize: { transaction: query, query } as unknown as Sequelize,
      schema: "variamos",
    } satisfies MigrationContext;

    await expect(migration.down?.({ context, name })).rejects.toThrow(
      "cannot be reverted",
    );
    expect(query).not.toHaveBeenCalled();
  });

  // From 0039 on (EV-148, INF-11): an index is built CONCURRENTLY, so that
  // the table stays writable meanwhile, and a migration that runs several
  // statements without building an index runs them in one transaction, so
  // that a stop in the middle leaves nothing half done
  const laterMigrations = migrationFiles.filter((name) => name >= "0039-");

  it.each(laterMigrations)("builds its indexes concurrently: %s", (name) => {
    const code = withoutComments(readFileSync(join(DIR, name), "utf8"));
    expect(code.match(/CREATE\s+(UNIQUE\s+)?INDEX(?!\s+CONCURRENTLY)/gi)).toBe(
      null,
    );
  });

  it.each(laterMigrations)(
    "runs its statements in one transaction: %s",
    (name) => {
      const code = withoutComments(readFileSync(join(DIR, name), "utf8"));
      const several =
        (code.match(/sequelize\.query\(/g) ?? []).length > 1 ||
        /for \([^)]*\)\s*\{[^}]*sequelize\.query\(/.test(code);
      const halfDone =
        several &&
        !code.includes("CONCURRENTLY") &&
        !code.includes("sequelize.transaction(");
      expect(halfDone).toBe(false);
    },
  );
});
