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
import {
  Configuration,
  ConfigurationKey,
  type ConfigurationValue,
} from "#src/Domain/Configuration/Entity/Configuration.js";
import { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import type { TransactionScope } from "#src/Domain/Core/Entity/TransactionScope.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import { SECRET_MASK } from "#src/Domain/Core/Secret/SecretMask.js";
import { runMigrations } from "#src/Infrastructure/database/Migrations/Migrator.js";
import { AesGcmSecretCipher } from "#src/Infrastructure/Security/AesGcmSecretCipher.js";
import type { ConfigurationRepositoryImpl } from "./ConfigurationRepository.js";
import { SecretConfigurationValue } from "./SecretConfigurationValue.js";

// Needs a disposable PostgreSQL, as the migration tests:
//   MIGRATIONS_TEST_DATABASE_URL=postgres://postgres:pg@localhost:55432/postgres npm test
const url = process.env.MIGRATIONS_TEST_DATABASE_URL;
const SCHEMA = "t_configuration_repository";
// The service signs in without any right on the structure, nor on temporary
// objects, as in production
const ACCOUNT = "t_configuration_account";

const productionSchema = () =>
  readFileSync(
    new URL(
      "../../Infrastructure/database/Migrations/fixtures/production-schema-2026-12-13.sql",
      import.meta.url,
    ),
    "utf8",
  ).replaceAll("variamos.", `"${SCHEMA}".`);

const setting = (
  key: string,
  fields: Partial<{
    value: ConfigurationValue;
    category: "general" | "security" | "monitoring";
    environmentScope: "all" | "production";
    isSecret: boolean;
  }> = {},
) =>
  new Configuration({
    key: new ConfigurationKey(key),
    value: "a value",
    type: "string",
    category: "general",
    requiresMfa: false,
    isSecret: false,
    environmentScope: "all",
    isReadOnly: false,
    targetServices: ["variamos_ms_admin"],
    updatedBy: "admin-1",
    ...fields,
  });

/** The settings on PostgreSQL (EV-94 V3c, TST-BACK-03). */
describe.skipIf(!url)("ConfigurationRepositoryImpl on PostgreSQL", () => {
  let setup: Sequelize;
  let orm: Sequelize;
  let scopeOf: (transaction: Transaction) => TransactionScope;
  let settings: ConfigurationRepositoryImpl;
  let withoutKey: ConfigurationRepositoryImpl;
  let withAnotherKey: ConfigurationRepositoryImpl;

  const stored = async (key: string) =>
    (
      await setup.query<{ value: unknown; updated_by: string | null }>(
        `SELECT value, updated_by FROM "${SCHEMA}".configurations
          WHERE key = :key`,
        { replacements: { key }, type: QueryTypes.SELECT },
      )
    )[0];

  const create = (
    repository: ConfigurationRepositoryImpl,
    row: Configuration,
  ) => repository.createConfiguration(new RequestModel("tx", row));

  const update = (
    repository: ConfigurationRepositoryImpl,
    key: string,
    value: ConfigurationValue,
    scope?: TransactionScope,
  ) =>
    repository.updateConfiguration(
      new RequestModel("tx", { key, value, operatorId: "admin-2" }),
      scope,
    );

  beforeAll(async () => {
    setup = new Sequelize(url as string, { logging: false });
    await setup.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await setup.query(`CREATE SCHEMA "${SCHEMA}"`);
    await setup.query(productionSchema());
    await runMigrations(setup, SCHEMA);
    const password = randomBytes(16).toString("hex");
    const [database] = await setup.query<{ name: string }>(
      "SELECT quote_ident(current_database()) AS name",
      { type: QueryTypes.SELECT },
    );
    await setup.query(`
      DROP ROLE IF EXISTS ${ACCOUNT};
      CREATE ROLE ${ACCOUNT} LOGIN PASSWORD '${password}';
      REVOKE TEMPORARY ON DATABASE ${database?.name} FROM PUBLIC;
      GRANT USAGE ON SCHEMA "${SCHEMA}" TO ${ACCOUNT};
      GRANT SELECT, INSERT, UPDATE, DELETE
        ON ALL TABLES IN SCHEMA "${SCHEMA}" TO ${ACCOUNT};
      GRANT USAGE ON ALL SEQUENCES IN SCHEMA "${SCHEMA}" TO ${ACCOUNT}`);

    // The models are bound to the connection read from the environment when
    // they load: point it at the test schema, then load them again
    const target = new URL(url as string);
    vi.stubEnv("DB_HOST", target.hostname);
    vi.stubEnv("DB_PORT", target.port || "5432");
    vi.stubEnv("DB_USER", ACCOUNT);
    vi.stubEnv("DB_PASSWORD", password);
    vi.stubEnv("DB_DATABASE", target.pathname.slice(1));
    vi.stubEnv("DB_SCHEMA", SCHEMA);
    vi.stubEnv("DB_SSL", "false");
    vi.resetModules();
    orm = (await import("#src/Infrastructure/VariamosORM.js")).default;
    ({ scopeOf } = await import("../transactionOf.js"));
    const { ConfigurationRepositoryImpl } = await import(
      "./ConfigurationRepository.js"
    );
    const cipherOf = (key: Buffer | null) =>
      new SecretConfigurationValue(new AesGcmSecretCipher(key));
    settings = new ConfigurationRepositoryImpl(cipherOf(randomBytes(32)));
    withoutKey = new ConfigurationRepositoryImpl(cipherOf(null));
    withAnotherKey = new ConfigurationRepositoryImpl(cipherOf(randomBytes(32)));
  });

  beforeEach(async () => {
    await setup.query(`TRUNCATE "${SCHEMA}".configurations CASCADE`);
  });

  afterAll(async () => {
    await orm?.close();
    await setup?.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await setup?.query(`DROP ROLE IF EXISTS ${ACCOUNT}`);
    await setup?.close();
  });

  describe("the list", () => {
    beforeEach(async () => {
      await create(
        settings,
        setting("security.lockout", { category: "security" }),
      );
      await create(
        settings,
        setting("general.motd", { environmentScope: "production" }),
      );
      await create(settings, setting("general.banner"));
    });

    const keysOf = async (filter: {
      category?: string;
      environmentScope?: string;
    }) =>
      (
        await settings.queryConfigurations(new RequestModel("tx", filter))
      ).data?.map(({ key }) => key.getValue());

    it("gives the settings in the order of their keys, by category and scope", async () => {
      expect(await keysOf({})).toEqual([
        "general.banner",
        "general.motd",
        "security.lockout",
      ]);
      expect(await keysOf({ category: "general" })).toEqual([
        "general.banner",
        "general.motd",
      ]);
      expect(
        await keysOf({ category: "general", environmentScope: "production" }),
      ).toEqual(["general.motd"]);
    });

    it("leaves out a row that breaks a rule, never the whole list", async () => {
      await setup.query(
        `INSERT INTO "${SCHEMA}".configurations
           (key, value, type, category, target_services, created_at, updated_at)
         VALUES ('general.odd', '"x"', 'string', 'unknown', '{}', now(), now()),
                ('Not A Key', '"x"', 'string', 'general', '{}', now(), now())`,
      );

      expect(await keysOf({})).toEqual([
        "general.banner",
        "general.motd",
        "security.lockout",
      ]);
    });
  });

  describe("a key", () => {
    it("is never overwritten by a new setting", async () => {
      await create(settings, setting("general.motd", { value: "first" }));

      const second = await create(
        settings,
        setting("general.motd", { value: "second" }),
      );

      expect(second.errorCode).toBe(DomainErrorCodes.DUPLICATE_ENTITY);
      expect((await stored("general.motd"))?.value).toBe("first");
    });

    it("goes to one of two simultaneous creations only", async () => {
      const results = await Promise.all(
        ["one", "two", "three"].map((value) =>
          create(settings, setting("general.motd", { value })),
        ),
      );

      expect(results.filter(({ errorCode }) => !errorCode)).toHaveLength(1);
      expect(
        results.filter(
          ({ errorCode }) => errorCode === DomainErrorCodes.DUPLICATE_ENTITY,
        ),
      ).toHaveLength(2);
    });

    it("that no row holds is not found, to read or to change", async () => {
      expect(
        (await settings.queryByKey(new RequestModel("tx", "general.none")))
          .errorCode,
      ).toBe(DomainErrorCodes.ENTITY_NOT_FOUND);
      expect((await update(settings, "general.none", "x")).errorCode).toBe(
        DomainErrorCodes.ENTITY_NOT_FOUND,
      );
    });
  });

  describe("a change", () => {
    it("writes the value and who changed it, on the key named only", async () => {
      await create(settings, setting("general.motd"));
      await create(settings, setting("general.banner"));

      const response = await update(settings, "general.motd", "new value");

      expect(response.data?.value).toBe("new value");
      expect(await stored("general.motd")).toEqual({
        value: "new value",
        updated_by: "admin-2",
      });
      expect(await stored("general.banner")).toEqual({
        value: "a value",
        updated_by: "admin-1",
      });
    });

    it("is undone with the transaction it was made in", async () => {
      await create(settings, setting("general.motd"));

      await expect(
        orm.transaction(async (transaction) => {
          await update(
            settings,
            "general.motd",
            "undone",
            scopeOf(transaction),
          );
          throw new Error("rolled back");
        }),
      ).rejects.toThrow("rolled back");

      expect((await stored("general.motd"))?.value).toBe("a value");
    });

    it("in a transaction holds the key until its end: a second change waits, then wins", async () => {
      await create(settings, setting("general.motd"));
      const order: string[] = [];

      let release = () => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let locked = () => {};
      const isLocked = new Promise<void>((resolve) => {
        locked = resolve;
      });

      const first = orm.transaction(async (transaction) => {
        await update(settings, "general.motd", "first", scopeOf(transaction));
        locked();
        await held;
        order.push("first committed");
      });
      await isLocked;
      const second = orm.transaction(async (transaction) => {
        await update(settings, "general.motd", "second", scopeOf(transaction));
        order.push("second written");
      });
      // The second change waits on the lock of the row
      await sleep(200);
      order.push("first released");
      release();
      await Promise.all([first, second]);

      expect(order).toEqual([
        "first released",
        "first committed",
        "second written",
      ]);
      expect((await stored("general.motd"))?.value).toBe("second");
    });
  });

  describe("a secret", () => {
    it("is stored encrypted and read in clear", async () => {
      await create(
        settings,
        setting("security.smtp_password", {
          category: "security",
          isSecret: true,
          value: "hidden-word",
        }),
      );

      const row = await stored("security.smtp_password");
      expect(JSON.stringify(row?.value)).not.toContain("hidden-word");
      expect(SecretConfigurationValue.isEncrypted(row?.value)).toBe(true);
      expect(
        (
          await settings.queryByKey(
            new RequestModel("tx", "security.smtp_password"),
          )
        ).data?.value,
      ).toBe("hidden-word");

      await update(settings, "security.smtp_password", "other-word");
      expect(
        JSON.stringify((await stored("security.smtp_password"))?.value),
      ).not.toContain("other-word");
      expect(
        (
          await settings.queryByKey(
            new RequestModel("tx", "security.smtp_password"),
          )
        ).data?.value,
      ).toBe("other-word");
    });

    it("is neither created nor changed without a key, and never in clear", async () => {
      const secret = setting("security.smtp_password", {
        category: "security",
        isSecret: true,
        value: "hidden-word",
      });

      expect((await create(withoutKey, secret)).errorCode).toBe(
        DomainErrorCodes.UNAVAILABLE,
      );
      expect(await stored("security.smtp_password")).toBeUndefined();

      await create(settings, secret);
      const before = await stored("security.smtp_password");
      expect(
        (await update(withoutKey, "security.smtp_password", "clear")).errorCode,
      ).toBe(DomainErrorCodes.UNAVAILABLE);
      expect(await stored("security.smtp_password")).toEqual(before);
    });

    it("reads as the mask with another key, not as its ciphertext", async () => {
      await create(
        settings,
        setting("security.smtp_password", {
          category: "security",
          isSecret: true,
          value: "hidden-word",
        }),
      );

      expect(
        (
          await withAnotherKey.queryByKey(
            new RequestModel("tx", "security.smtp_password"),
          )
        ).data?.value,
      ).toBe(SECRET_MASK);
    });

    it("returns secrets masked on queryConfigurations without requiring the encryption key", async () => {
      await create(
        settings,
        setting("security.smtp_password", {
          category: "security",
          isSecret: true,
          value: "hidden-word",
        }),
      );

      const listed = await withoutKey.queryConfigurations(
        new RequestModel("tx", { category: "security" }),
      );
      expect(listed.errorCode).toBeUndefined();
      expect(listed.data?.[0]?.value).toBe(SECRET_MASK);
    });

    it("fetches multiple keys in one query via queryByKeys", async () => {
      await create(settings, setting("general.motd", { value: "hello" }));
      await create(settings, setting("general.banner", { value: "world" }));

      const fetched = await settings.queryByKeys(
        new RequestModel("tx", [
          "general.motd",
          "general.banner",
          "general.missing",
        ]),
      );

      expect(fetched.errorCode).toBeUndefined();
      expect(
        fetched.data?.map((config) => [config.key.getValue(), config.value]),
      ).toEqual([
        ["general.banner", "world"],
        ["general.motd", "hello"],
      ]);
    });
  });
});
