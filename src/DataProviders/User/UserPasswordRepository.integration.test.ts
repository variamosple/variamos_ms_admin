import { readFileSync } from "node:fs";
import bcrypt from "bcrypt";
import { QueryTypes, Sequelize } from "sequelize";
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
import { PasswordUpdate } from "#src/Domain/User/Entity/PasswordUpdate.js";
import { runMigrations } from "#src/Infrastructure/database/Migrations/Migrator.js";
import { BcryptPasswordHasher } from "#src/Infrastructure/Security/BcryptPasswordHasher.js";
import type { UserPasswordRepositoryImpl } from "./UserPasswordRepository.js";

// Needs a disposable PostgreSQL, as the migration tests:
//   MIGRATIONS_TEST_DATABASE_URL=postgres://postgres:pg@localhost:55432/postgres npm test
const url = process.env.MIGRATIONS_TEST_DATABASE_URL;
const SCHEMA = "t_user_password_repository";

const productionSchema = () =>
  readFileSync(
    new URL(
      "../../Infrastructure/database/Migrations/fixtures/production-schema-2026-12-13.sql",
      import.meta.url,
    ),
    "utf8",
  ).replaceAll("variamos.", `"${SCHEMA}".`);

const OLD = "Old-password-1";
const NEW = "New-password-1";
const HOUR = 3_600_000;

/** Passwords, changed and reset, on PostgreSQL (EV-94 V3c, TST-BACK-03). */
describe.skipIf(!url)("UserPasswordRepositoryImpl on PostgreSQL", () => {
  let setup: Sequelize;
  let orm: Sequelize;
  let passwords: UserPasswordRepositoryImpl;
  let oldHash: string;

  const select = <T extends object>(sql: string) =>
    setup.query<T>(sql, { type: QueryTypes.SELECT });

  const addAccount = (
    id: string,
    state: { password?: string | null; enabled?: boolean; deleted?: boolean },
  ) =>
    setup.query(
      `INSERT INTO "${SCHEMA}"."user"
         (id, "user", name, email, password, is_enabled, is_deleted)
       VALUES (:id, :id, :id, :id || '@uni.edu', :password, :enabled,
               :deleted)`,
      {
        replacements: {
          id,
          password: oldHash,
          enabled: true,
          deleted: false,
          ...state,
        },
      },
    );

  const hashOf = async (id: string) =>
    (
      await select<{ password: string | null }>(
        `SELECT password FROM "${SCHEMA}"."user" WHERE id = '${id}'`,
      )
    )[0]?.password ?? null;

  // What a change of password must clear, for one account and another
  const addTraces = async (...userIds: string[]) => {
    for (const userId of userIds) {
      await setup.query(
        `INSERT INTO "${SCHEMA}".user_mfa_trusted_device
           (user_id, token_hash, expires_at)
         VALUES (:userId, :userId || '-device', now() + interval '1 day');
         INSERT INTO "${SCHEMA}".password_reset_tokens
           (user_id, token_hash, expires_at)
         VALUES (:userId, :userId || '-link', now() + interval '1 hour')`,
        { replacements: { userId } },
      );
    }
  };

  const traces = async (userId: string) => {
    const [row] = await select<{
      devices: number;
      open: number;
      cutoff: number;
    }>(
      `SELECT
         (SELECT count(*)::int FROM "${SCHEMA}".user_mfa_trusted_device
           WHERE user_id = '${userId}') AS devices,
         (SELECT count(*)::int FROM "${SCHEMA}".password_reset_tokens
           WHERE user_id = '${userId}' AND used_at IS NULL) AS open,
         (SELECT count(*)::int FROM "${SCHEMA}".user_session_cutoff
           WHERE user_id = '${userId}') AS cutoff`,
    );
    return row;
  };

  const change = (id: string, current: string, next = NEW) =>
    passwords.updateUserPassword(
      new RequestModel(
        "tx",
        PasswordUpdate.builder()
          .setId(id)
          .setCurrentPassword(current)
          .setNewPassword(next)
          .setPasswordConfirmation(next)
          .build(),
      ),
    );

  const linkUsed = async (tokenHash: string) =>
    (
      await select<{ used: boolean }>(
        `SELECT used_at IS NOT NULL AS used
           FROM "${SCHEMA}".password_reset_tokens
          WHERE token_hash = '${tokenHash}'`,
      )
    )[0]?.used;

  beforeAll(async () => {
    setup = new Sequelize(url as string, { logging: false });
    await setup.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await setup.query(`CREATE SCHEMA "${SCHEMA}"`);
    await setup.query(productionSchema());
    await runMigrations(setup, SCHEMA);
    oldHash = await bcrypt.hash(OLD, 4);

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
    const { UserPasswordRepositoryImpl } = await import(
      "./UserPasswordRepository.js"
    );
    passwords = new UserPasswordRepositoryImpl(
      new BcryptPasswordHasher({ getCost: async () => 4 }),
    );
  });

  beforeEach(async () => {
    await setup.query(
      `DROP TRIGGER IF EXISTS refuse_close ON "${SCHEMA}".password_reset_tokens;
       DELETE FROM "${SCHEMA}".configurations
        WHERE key = 'security.roles.sign_up_role_ids';
       TRUNCATE "${SCHEMA}"."user", "${SCHEMA}".user_role,
                "${SCHEMA}".user_mfa_trusted_device,
                "${SCHEMA}".password_reset_tokens,
                "${SCHEMA}".user_session_cutoff CASCADE`,
    );
    await addAccount("u-ana", {});
    await addAccount("u-bruno", {});
  });

  afterAll(async () => {
    await orm?.close();
    await setup?.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await setup?.close();
  });

  describe("a change by the owner", () => {
    it("stores the new password, and ends what the old one had opened, for that account only", async () => {
      await addTraces("u-ana", "u-bruno");

      const response = await change("u-ana", OLD);

      expect(response.errorCode).toBeUndefined();
      expect(await bcrypt.compare(NEW, (await hashOf("u-ana")) ?? "")).toBe(
        true,
      );
      expect(await traces("u-ana")).toEqual({ devices: 0, open: 0, cutoff: 1 });
      expect(await traces("u-bruno")).toEqual({
        devices: 1,
        open: 1,
        cutoff: 0,
      });
    });

    it("refuses a wrong current password, and writes nothing", async () => {
      await addTraces("u-ana");

      const response = await change("u-ana", "Wrong-password-1");

      expect(response.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
      expect(await hashOf("u-ana")).toBe(oldHash);
      expect(await traces("u-ana")).toEqual({ devices: 1, open: 1, cutoff: 0 });
    });

    it("refuses an account without a password, and one that does not exist", async () => {
      await addAccount("u-google", { password: null });

      expect((await change("u-google", OLD)).errorCode).toBe(
        DomainErrorCodes.INVALID_INPUT,
      );
      expect(await hashOf("u-google")).toBeNull();
      expect((await change("u-nobody", OLD)).errorCode).toBe(
        DomainErrorCodes.ENTITY_NOT_FOUND,
      );
    });

    it("changes nothing at all when one of its writes fails", async () => {
      await addTraces("u-ana");
      await setup.query(
        `CREATE OR REPLACE FUNCTION "${SCHEMA}".refuse() RETURNS trigger
           LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$;
         CREATE TRIGGER refuse_close BEFORE UPDATE
           ON "${SCHEMA}".password_reset_tokens
           FOR EACH ROW EXECUTE FUNCTION "${SCHEMA}".refuse();`,
      );

      const response = await change("u-ana", OLD);

      expect(response.errorCode).toBe(DomainErrorCodes.SYSTEM_ERROR);
      expect(await hashOf("u-ana")).toBe(oldHash);
      expect(await traces("u-ana")).toEqual({ devices: 1, open: 1, cutoff: 0 });
    });
  });

  describe("a reset link", () => {
    const save = (userId: string, tokenHash: string, inMs = HOUR) =>
      passwords.savePasswordResetToken(
        userId,
        tokenHash,
        new Date(Date.now() + inMs),
      );

    it("is read back with the state of its account", async () => {
      await addAccount("u-off", { enabled: false });
      await addAccount("u-gone", { deleted: true });
      await save("u-ana", "h-ana");
      await save("u-off", "h-off");
      await save("u-gone", "h-gone");

      const active = async (hash: string) =>
        (await passwords.getPasswordResetToken(hash))?.isUserActive;

      expect(await passwords.getPasswordResetToken("h-ana")).toMatchObject({
        userId: "u-ana",
        usedAt: null,
        isUserActive: true,
      });
      expect(await active("h-off")).toBe(false);
      expect(await active("h-gone")).toBe(false);
      expect(await passwords.getPasswordResetToken("h-unknown")).toBeNull();
    });

    it("sets the new password once, then is used, and closes the other links of the account", async () => {
      await addTraces("u-ana", "u-bruno");
      await save("u-ana", "h-ana");

      expect(await passwords.resetPasswordWithToken("h-ana", NEW)).toBe(
        "reset",
      );
      expect(await bcrypt.compare(NEW, (await hashOf("u-ana")) ?? "")).toBe(
        true,
      );
      expect(await traces("u-ana")).toEqual({ devices: 0, open: 0, cutoff: 1 });
      expect(await traces("u-bruno")).toEqual({
        devices: 1,
        open: 1,
        cutoff: 0,
      });
      expect(
        await passwords.resetPasswordWithToken("h-ana", "Other-password-1"),
      ).toBe("invalid_token");
    });

    it("sets one password only when used twice at the same time", async () => {
      await save("u-ana", "h-ana");

      const outcomes = await Promise.all([
        passwords.resetPasswordWithToken("h-ana", "First-password-1"),
        passwords.resetPasswordWithToken("h-ana", "Second-password-1"),
      ]);

      expect([...outcomes].sort((a, b) => a.localeCompare(b))).toEqual([
        "invalid_token",
        "reset",
      ]);
      const winner = outcomes[0] === "reset" ? "First" : "Second";
      expect(
        await bcrypt.compare(
          `${winner}-password-1`,
          (await hashOf("u-ana")) ?? "",
        ),
      ).toBe(true);
    });

    it("is refused once expired, and the password stays", async () => {
      await save("u-ana", "h-ana", -1000);

      expect(await passwords.resetPasswordWithToken("h-ana", NEW)).toBe(
        "invalid_token",
      );
      expect(await hashOf("u-ana")).toBe(oldHash);
    });

    it("changes nothing for a closed account, nor for the same password, and stays usable", async () => {
      await addAccount("u-off", { enabled: false });
      await save("u-off", "h-off");
      await save("u-ana", "h-ana");

      expect(await passwords.resetPasswordWithToken("h-off", NEW)).toBe(
        "inactive_account",
      );
      expect(await hashOf("u-off")).toBe(oldHash);
      expect(await passwords.resetPasswordWithToken("h-ana", OLD)).toBe(
        "same_password",
      );
      expect(await linkUsed("h-ana")).toBe(false);
      expect(await passwords.resetPasswordWithToken("h-ana", NEW)).toBe(
        "reset",
      );
    });
  });
});
