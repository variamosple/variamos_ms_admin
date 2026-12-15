import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { QueryTypes, Sequelize, type Transaction } from "sequelize";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import { SECRET_MASK } from "#src/Domain/Core/Secret/SecretMask.js";
import { runMigrations } from "#src/Infrastructure/database/Migrations/Migrator.js";
import { AesGcmSecretCipher } from "#src/Infrastructure/Security/AesGcmSecretCipher.js";
import { SecretConfigurationValue } from "../Configuration/SecretConfigurationValue.js";
import type { MicroServiceConfigRepositoryImpl } from "./MicroServiceConfigRepository.js";

// Needs a disposable PostgreSQL, as the migration tests:
//   MIGRATIONS_TEST_DATABASE_URL=postgres://postgres:pg@localhost:55432/postgres npm test
const url = process.env.MIGRATIONS_TEST_DATABASE_URL;
const SCHEMA = "t_microservice_config_repository";

const productionSchema = () =>
  readFileSync(
    new URL(
      "../../Infrastructure/database/Migrations/fixtures/production-schema-2026-12-13.sql",
      import.meta.url,
    ),
    "utf8",
  ).replaceAll("variamos.", `"${SCHEMA}".`);

interface StoredSetting {
  key: string;
  value: unknown;
  type: string;
  category: string;
  targets: string[];
  isSecret: boolean;
  isReadOnly: boolean;
  requiresMfa: boolean;
}

const SERVICE = "variamos_ms_languages";

/**
 * The configuration of each service on PostgreSQL (EV-94 V3c, TST-BACK-03):
 * the keys a service reads, a change and its line of the audit log written
 * together, changes at the same time, secrets.
 */
describe.skipIf(!url)("MicroServiceConfigRepositoryImpl on PostgreSQL", () => {
  let setup: Sequelize;
  let orm: Sequelize;
  let configs: MicroServiceConfigRepositoryImpl;
  let withoutKey: MicroServiceConfigRepositoryImpl;
  let cipher: SecretConfigurationValue;

  const select = <T extends object>(
    sql: string,
    replacements: Record<string, unknown> = {},
  ) => setup.query<T>(sql, { type: QueryTypes.SELECT, replacements });

  const store = (fields: Partial<StoredSetting> & { key: string }) => {
    const setting: StoredSetting = {
      value: 10,
      type: "number",
      category: "env",
      targets: [SERVICE],
      isSecret: false,
      isReadOnly: false,
      requiresMfa: false,
      ...fields,
    };
    return setup.query(
      `INSERT INTO "${SCHEMA}".configurations
         (key, value, type, category, target_services, is_secret,
          is_read_only, requires_mfa, created_at, updated_at)
       VALUES (:key, CAST(:value AS jsonb), :type, :category,
               CAST(:targets AS varchar[]), :isSecret, :isReadOnly,
               :requiresMfa, now(), now())`,
      {
        replacements: {
          ...setting,
          value: JSON.stringify(setting.value),
          targets: `{${setting.targets.join(",")}}`,
        },
      },
    );
  };

  const update = (
    key: string,
    value: string,
    serviceName = SERVICE,
    repository = configs,
  ) =>
    repository.updateConfiguration(
      new RequestModel("tx", { serviceName, key, value, operatorId: "u-ana" }),
    );

  const stored = async (key: string) =>
    (
      await select<{
        value: unknown;
        type: string;
        category: string;
        target_services: string[];
        updated_by: string | null;
      }>(
        `SELECT value, type, category, target_services, updated_by
           FROM "${SCHEMA}".configurations WHERE key = :key`,
        { key },
      )
    )[0];

  const auditLines = () =>
    select<{
      service_name: string;
      action_type: string;
      details: { key: string; newValue: string };
      performed_by: string;
    }>(
      `SELECT service_name, action_type, details, performed_by
         FROM "${SCHEMA}".microservice_audit_logs ORDER BY id`,
    );

  // Sessions of the test database waiting for a lock on the test schema
  const waiting = async () =>
    (
      await select<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE wait_event_type = 'Lock' AND query LIKE :schema`,
        { schema: `%${SCHEMA}%` },
      )
    )[0]?.n ?? 0;

  const untilWaiting = async (count: number) => {
    for (let i = 0; i < 100 && (await waiting()) < count; i++) {
      await sleep(20);
    }
  };

  beforeAll(async () => {
    setup = new Sequelize(url as string, { logging: false });
    await setup.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await setup.query(`CREATE SCHEMA "${SCHEMA}"`);
    await setup.query(productionSchema());
    await runMigrations(setup, SCHEMA);

    // The models are bound to the connection read from the environment when
    // they load: point it at the test schema, then load them again
    const target = new URL(url as string);
    vi.stubEnv("DB_HOST", target.hostname);
    vi.stubEnv("DB_PORT", target.port || "5432");
    vi.stubEnv("DB_USER", decodeURIComponent(target.username));
    vi.stubEnv("DB_PASSWORD", decodeURIComponent(target.password));
    vi.stubEnv("DB_DATABASE", target.pathname.slice(1));
    vi.stubEnv("DB_SCHEMA", SCHEMA);
    vi.stubEnv("DB_SSL", "false");
    vi.resetModules();
    orm = (await import("#src/Infrastructure/VariamosORM.js")).default;
    const { MicroServiceConfigRepositoryImpl } = await import(
      "./MicroServiceConfigRepository.js"
    );
    cipher = new SecretConfigurationValue(
      new AesGcmSecretCipher(randomBytes(32)),
    );
    configs = new MicroServiceConfigRepositoryImpl({ secrets: cipher });
    withoutKey = new MicroServiceConfigRepositoryImpl({
      secrets: new SecretConfigurationValue(new AesGcmSecretCipher(null)),
    });
  });

  beforeEach(async () => {
    await setup.query(
      `TRUNCATE "${SCHEMA}".configurations, "${SCHEMA}".microservice_audit_logs
         CASCADE`,
    );
  });

  afterAll(async () => {
    await orm?.close();
    await setup?.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await setup?.close();
  });

  describe("the keys of a service", () => {
    it("are those that target it or every service, by key", async () => {
      await store({ key: "languages.timeout_ms", targets: [SERVICE] });
      await store({
        key: "general.motd",
        value: "Hi",
        type: "string",
        targets: ["all"],
      });
      await store({
        key: "app.page_size",
        targets: ["variamos_ms_admin", SERVICE],
      });
      await store({ key: "admin.only", targets: ["variamos_ms_admin"] });
      // A part of a name is not the name
      await store({ key: "languages.other", targets: ["variamos_ms_lang"] });

      const response = await configs.queryConfigurations(
        new RequestModel("tx", SERVICE),
      );

      expect(response.data?.map(({ key }) => key)).toEqual([
        "app.page_size",
        "general.motd",
        "languages.timeout_ms",
      ]);
      expect(response.totalCount).toBe(3);
      expect(response.data?.[1]).toMatchObject({
        serviceName: SERVICE,
        value: "Hi",
        type: "string",
      });
    });

    it("show a secret in clear, or masked when it cannot be decrypted", async () => {
      await store({
        key: "languages.api_key",
        type: "string",
        isSecret: true,
        value: cipher.encrypt("languages.api_key", "k-123"),
      });

      const [clear] =
        (await configs.queryConfigurations(new RequestModel("tx", SERVICE)))
          .data ?? [];
      const [masked] =
        (await withoutKey.queryConfigurations(new RequestModel("tx", SERVICE)))
          .data ?? [];

      expect(clear?.value).toBe("k-123");
      expect(masked?.value).toBe(SECRET_MASK);
    });

    it("are refused without a service name", async () => {
      const response = await configs.queryConfigurations(
        new RequestModel("tx", ""),
      );

      expect(response.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
    });
  });

  describe("a change", () => {
    it("writes the typed value, its author and its line of the audit log together", async () => {
      await store({ key: "languages.timeout_ms", value: 10 });

      const response = await update("languages.timeout_ms", "250");

      expect(response.errorCode).toBeUndefined();
      expect(response.data).toMatchObject({ value: "250", updatedBy: "u-ana" });
      expect(await stored("languages.timeout_ms")).toMatchObject({
        value: 250,
        updated_by: "u-ana",
      });
      expect(await auditLines()).toEqual([
        {
          service_name: SERVICE,
          action_type: "CONFIG_UPDATE",
          details: { key: "languages.timeout_ms", newValue: "250" },
          performed_by: "u-ana",
        },
      ]);
    });

    it("of a new key creates it for this service alone, with the type of its value", async () => {
      const response = await update("languages.features", '["a","b"]');

      expect(response.errorCode).toBeUndefined();
      expect(await stored("languages.features")).toMatchObject({
        value: ["a", "b"],
        type: "array",
        category: "env",
        target_services: [SERVICE],
        updated_by: "u-ana",
      });
      expect(await auditLines()).toHaveLength(1);
    });

    it("is refused, with nothing written, when the key does not apply, is read-only, asks for MFA or does not match its type", async () => {
      await store({ key: "admin.only", targets: ["variamos_ms_admin"] });
      await store({ key: "languages.fixed", isReadOnly: true });
      await store({ key: "languages.guarded", requiresMfa: true });
      await store({ key: "languages.timeout_ms" });

      const answers = [
        await update("admin.only", "5"),
        await update("languages.fixed", "5"),
        await update("languages.guarded", "5"),
        await update("languages.timeout_ms", "soon"),
        await update("security.jwt_ttl", "5"),
        await update("Not A Key", "5"),
      ];

      expect(answers.map(({ errorCode }) => errorCode)).toEqual([
        DomainErrorCodes.FORBIDDEN,
        DomainErrorCodes.INVALID_INPUT,
        DomainErrorCodes.MFA_REQUIRED,
        DomainErrorCodes.INVALID_INPUT,
        DomainErrorCodes.FORBIDDEN,
        DomainErrorCodes.INVALID_INPUT,
      ]);
      expect(await stored("languages.timeout_ms")).toMatchObject({ value: 10 });
      expect(await stored("security.jwt_ttl")).toBeUndefined();
      expect(await auditLines()).toEqual([]);
    });

    it("of a secret is stored encrypted, never written in clear to the audit log, and refused without a key", async () => {
      await store({
        key: "languages.api_key",
        type: "string",
        isSecret: true,
        value: cipher.encrypt("languages.api_key", "old"),
      });

      const refused = await update(
        "languages.api_key",
        "k-456",
        SERVICE,
        withoutKey,
      );
      const written = await update("languages.api_key", "k-456");
      const row = await stored("languages.api_key");

      expect(refused.errorCode).toBe(DomainErrorCodes.UNAVAILABLE);
      expect(written.data?.value).toBe("k-456");
      expect(JSON.stringify(row?.value)).not.toContain("k-456");
      expect(cipher.decrypt("languages.api_key", row?.value as never)).toBe(
        "k-456",
      );
      expect(await auditLines()).toMatchObject([
        { details: { key: "languages.api_key", newValue: SECRET_MASK } },
      ]);
    });

    it("waits for a change of the same key in progress, then applies after it", async () => {
      await store({ key: "languages.timeout_ms", value: 10 });

      let release = () => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let locked = () => {};
      const isLocked = new Promise<void>((resolve) => {
        locked = resolve;
      });
      const holder = setup.transaction(async (transaction: Transaction) => {
        await setup.query(
          `UPDATE "${SCHEMA}".configurations SET value = '20'
            WHERE key = 'languages.timeout_ms'`,
          { transaction },
        );
        locked();
        await held;
      });
      await isLocked;
      const change = update("languages.timeout_ms", "30");
      await sleep(200);
      release();
      await holder;
      const response = await change;

      expect(response.errorCode).toBeUndefined();
      expect(await stored("languages.timeout_ms")).toMatchObject({ value: 30 });
    });

    it("of a new key created meanwhile by another change applies to it, without failing", async () => {
      // Another change creates the key and has not committed yet: the three
      // changes find no row, then meet the row of the other one
      let release = () => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let created = () => {};
      const isCreated = new Promise<void>((resolve) => {
        created = resolve;
      });
      const holder = setup.transaction(async (transaction: Transaction) => {
        await setup.query(
          `INSERT INTO "${SCHEMA}".configurations
             (key, value, type, category, target_services, created_at,
              updated_at)
           VALUES ('languages.retries', '0', 'number', 'env',
                   '{${SERVICE}}', now(), now())`,
          { transaction },
        );
        created();
        await held;
      });
      await isCreated;
      const changes = Promise.all([
        update("languages.retries", "1"),
        update("languages.retries", "2"),
        update("languages.retries", "3"),
      ]);
      await untilWaiting(3);
      release();
      await holder;
      const answers = await changes;

      expect(answers.map(({ errorCode }) => errorCode)).toEqual([
        undefined,
        undefined,
        undefined,
      ]);
      const rows = await select<{ value: number }>(
        `SELECT value FROM "${SCHEMA}".configurations
          WHERE key = 'languages.retries'`,
      );
      expect(rows).toHaveLength(1);
      expect([1, 2, 3]).toContain(rows[0]?.value);
      expect(await auditLines()).toHaveLength(3);
    });

    it("is refused without a service name or a key", async () => {
      const noKey = await update("", "5");
      const noService = await update("languages.timeout_ms", "5", "");

      expect(noKey.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
      expect(noService.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
    });
  });
});
