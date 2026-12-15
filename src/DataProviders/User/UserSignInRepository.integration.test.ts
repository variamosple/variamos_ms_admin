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
import { User } from "#src/Domain/User/Entity/User.js";
import { UserRegistration } from "#src/Domain/User/Entity/UserRegistration.js";
import { runMigrations } from "#src/Infrastructure/database/Migrations/Migrator.js";
import { BcryptPasswordHasher } from "#src/Infrastructure/Security/BcryptPasswordHasher.js";
import type { UserSignInRepositoryImpl } from "./UserSignInRepository.js";

// Needs a disposable PostgreSQL, as the migration tests:
//   MIGRATIONS_TEST_DATABASE_URL=postgres://postgres:pg@localhost:55432/postgres npm test
const url = process.env.MIGRATIONS_TEST_DATABASE_URL;
const SCHEMA = "t_user_sign_in_repository";

const productionSchema = () =>
  readFileSync(
    new URL(
      "../../Infrastructure/database/Migrations/fixtures/production-schema-2026-12-13.sql",
      import.meta.url,
    ),
    "utf8",
  ).replaceAll("variamos.", `"${SCHEMA}".`);

const PASSWORD = "Sign-up-password-1";

/** Sign-up and sign-in on PostgreSQL (EV-94 V3c, TST-BACK-03). */
describe.skipIf(!url)("UserSignInRepositoryImpl on PostgreSQL", () => {
  let setup: Sequelize;
  let orm: Sequelize;
  let signIn: UserSignInRepositoryImpl;

  const select = <T extends object>(sql: string) =>
    setup.query<T>(sql, { type: QueryTypes.SELECT });

  const addAccount = (
    id: string,
    email: string,
    state: { deleted?: boolean; password?: string | null } = {},
  ) =>
    setup.query(
      `INSERT INTO "${SCHEMA}"."user"
         (id, "user", name, email, password, is_enabled, is_deleted)
       VALUES (:id, :id, :id, :email, :password, true, :deleted)`,
      {
        replacements: {
          id,
          email,
          deleted: false,
          password: null,
          ...state,
        },
      },
    );

  const accounts = () =>
    select<{ email: string }>(
      `SELECT email FROM "${SCHEMA}"."user" ORDER BY email`,
    ).then((rows) => rows.map(({ email }) => email));

  const signUp = (email: string, name = "New person") =>
    signIn.signUp(
      new RequestModel(
        "tx",
        new UserRegistration(name, email, PASSWORD, PASSWORD),
      ),
    );

  const google = (email: string) =>
    signIn.findOrCreateUser(
      new RequestModel(
        "tx",
        User.builder()
          .setUser("google-user")
          .setName("Google person")
          .setEmail(email)
          .build(),
      ),
    );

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
    const { UserSignInRepositoryImpl } = await import(
      "./UserSignInRepository.js"
    );
    signIn = new UserSignInRepositoryImpl(
      new BcryptPasswordHasher({ getCost: async () => 4 }),
    );
  });

  beforeEach(async () => {
    await setup.query(
      `DELETE FROM "${SCHEMA}".configurations
        WHERE key = 'security.roles.sign_up_role_ids';
       TRUNCATE "${SCHEMA}"."user", "${SCHEMA}".user_role, "${SCHEMA}".role,
                "${SCHEMA}".role_permission, "${SCHEMA}".permission,
                "${SCHEMA}".user_google_identity CASCADE`,
    );
  });

  afterAll(async () => {
    await orm?.close();
    await setup?.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await setup?.close();
  });

  describe("a sign-up", () => {
    it("stores the address cleaned and the password hashed, with the roles the configuration names", async () => {
      const [teacher, student] = await select<{ id: number }>(
        `INSERT INTO "${SCHEMA}".role (name) VALUES ('Teacher'), ('Student')
         RETURNING id`,
      );
      await setup.query(
        `INSERT INTO "${SCHEMA}".configurations
           (key, value, type, category, target_services, created_at,
            updated_at)
         VALUES ('security.roles.sign_up_role_ids', :ids, 'json', 'security',
                 '{admin}', now(), now())`,
        { replacements: { ids: JSON.stringify([student?.id]) } },
      );

      const response = await signUp(" New.Person@Uni.EDU ");

      expect(response.errorCode).toBeUndefined();
      expect(response.data?.email).toBe("new.person@uni.edu");
      const [stored] = await select<{ password: string; roles: number[] }>(
        `SELECT u.password,
                array(SELECT role_id FROM "${SCHEMA}".user_role ur
                       WHERE ur.user_id = u.id) AS roles
           FROM "${SCHEMA}"."user" u WHERE u.email = 'new.person@uni.edu'`,
      );
      expect(await bcrypt.compare(PASSWORD, stored?.password ?? "")).toBe(true);
      expect(stored?.roles).toEqual([student?.id]);
      expect(stored?.roles).not.toContain(teacher?.id);
    });

    it("is refused for an address taken in another case, even by a deleted account", async () => {
      await addAccount("u-ana", "ana@uni.edu");
      await addAccount("u-old", "old@uni.edu", { deleted: true });

      expect((await signUp("ANA@uni.edu")).errorCode).toBe(
        DomainErrorCodes.DUPLICATE_ENTITY,
      );
      expect((await signUp("old@uni.edu")).errorCode).toBe(
        DomainErrorCodes.DUPLICATE_ENTITY,
      );
      expect(await accounts()).toEqual(["ana@uni.edu", "old@uni.edu"]);
    });

    it("creates one account only for simultaneous sign-ups of one address", async () => {
      const answers = await Promise.all([
        signUp("same@uni.edu", "First"),
        signUp("Same@uni.edu", "Second"),
        signUp("SAME@uni.edu", "Third"),
      ]);

      expect(
        answers
          .map(({ errorCode }) => errorCode ?? "created")
          .sort((a, b) => a.localeCompare(b)),
      ).toEqual(["created", "DUPLICATE_ENTITY", "DUPLICATE_ENTITY"]);
      expect(await accounts()).toEqual(["same@uni.edu"]);
    });
  });

  describe("a sign-in with a password", () => {
    it("finds the account by its address in any case, the living one first", async () => {
      await addAccount("u-old", "ana@uni.edu", { deleted: true });
      await addAccount("u-ana", "ana@uni.edu", { password: "hash" });

      const found = await signIn.findPasswordAccount({ email: "ANA@Uni.edu" });

      expect(found?.user.id).toBe("u-ana");
      expect(found?.passwordHash).toBe("hash");
      expect(
        (await signIn.findPasswordAccount({ id: "u-old" }))?.user.isDeleted,
      ).toBe(true);
      expect(
        await signIn.findPasswordAccount({ email: "nobody@uni.edu" }),
      ).toBeNull();
    });

    it("records the date, keeps a new hash, and gives the roles and permissions held", async () => {
      await addAccount("u-ana", "ana@uni.edu", { password: "old-hash" });
      await setup.query(
        `UPDATE "${SCHEMA}"."user" SET last_login = '2020-01-01'
          WHERE id = 'u-ana';
         INSERT INTO "${SCHEMA}".role (id, name) OVERRIDING SYSTEM VALUE
           VALUES (1, 'Teacher'), (2, 'Admin');
         INSERT INTO "${SCHEMA}".permission (id, name)
           VALUES (1, 'projects::query'), (2, 'admin::users::query');
         INSERT INTO "${SCHEMA}".role_permission (role_id, permission_id)
           VALUES (1, 1), (2, 1), (2, 2);
         INSERT INTO "${SCHEMA}".user_role (user_id, role_id)
           VALUES ('u-ana', 1);`,
      );
      const account = await signIn.findPasswordAccount({ id: "u-ana" });

      const user = await signIn.recordSignIn(account?.user as User, "new-hash");

      expect(user.roles).toEqual(["Teacher"]);
      expect(user.permissions).toEqual(["projects::query"]);
      const [stored] = await select<{ password: string; recent: boolean }>(
        `SELECT password, last_login > now() - interval '1 minute' AS recent
           FROM "${SCHEMA}"."user" WHERE id = 'u-ana'`,
      );
      expect(stored).toEqual({ password: "new-hash", recent: true });
    });
  });

  describe("a sign-in with Google", () => {
    it("signs in the account of the address in any case, without creating one", async () => {
      await addAccount("u-ana", "ana@uni.edu");

      const response = await google("Ana@Uni.edu");

      expect(response.data?.id).toBe("u-ana");
      expect(await accounts()).toEqual(["ana@uni.edu"]);
    });

    it("creates one account only for simultaneous first sign-ins", async () => {
      const answers = await Promise.all([
        google("new@uni.edu"),
        google("New@uni.edu"),
        google("NEW@uni.edu"),
      ]);

      expect(answers.map(({ errorCode }) => errorCode)).toEqual([
        undefined,
        undefined,
        undefined,
      ]);
      expect(new Set(answers.map(({ data }) => data?.id)).size).toBe(1);
      expect(await accounts()).toEqual(["new@uni.edu"]);
    });

    it("keeps the first link of an identity, and clears an unused password only when unchanged", async () => {
      await addAccount("u-ana", "ana@uni.edu", { password: "unused" });
      await addAccount("u-bruno", "bruno@uni.edu", { password: "chosen" });

      await signIn.linkGoogleIdentity("u-ana", "sub-1", "unused");
      await signIn.linkGoogleIdentity("u-bruno", "sub-1");
      // The password was changed since: not the unused one any more
      await signIn.linkGoogleIdentity("u-bruno", "sub-2", "unused");

      expect((await signIn.findGoogleAccount("sub-1"))?.id).toBe("u-ana");
      expect((await signIn.findGoogleAccount("sub-2"))?.id).toBe("u-bruno");
      expect(await signIn.findGoogleAccount("sub-3")).toBeNull();
      expect(
        await select(`SELECT id, password FROM "${SCHEMA}"."user" ORDER BY id`),
      ).toEqual([
        { id: "u-ana", password: null },
        { id: "u-bruno", password: "chosen" },
      ]);
    });
  });

  it("says whether an account exists", async () => {
    await addAccount("u-ana", "ana@uni.edu");

    const exists = async (id: string) =>
      (await signIn.userExists(new RequestModel("tx", id))).data;

    expect(await exists("u-ana")).toBe(true);
    expect(await exists("u-nobody")).toBe(false);
  });
});
