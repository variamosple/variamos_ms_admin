import { readFileSync } from "node:fs";
import { Sequelize } from "sequelize";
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
import { PersonalInformationUpdate } from "#src/Domain/User/Entity/PersonalInformationUpdate.js";
import {
  UserFilter,
  type UserFilterFields,
} from "#src/Domain/User/Entity/UserFilter.js";
import { runMigrations } from "#src/Infrastructure/database/Migrations/Migrator.js";
import type { UserRepositoryImpl } from "./UserRepository.js";

// Needs a disposable PostgreSQL, as the migration tests:
//   MIGRATIONS_TEST_DATABASE_URL=postgres://postgres:pg@localhost:55432/postgres npm test
const url = process.env.MIGRATIONS_TEST_DATABASE_URL;
const SCHEMA = "t_user_repository";

const productionSchema = () =>
  readFileSync(
    new URL(
      "../../Infrastructure/database/Migrations/fixtures/production-schema-2026-12-13.sql",
      import.meta.url,
    ),
    "utf8",
  ).replaceAll("variamos.", `"${SCHEMA}".`);

interface Account {
  id: string;
  name: string;
  email: string;
  createdAt?: string;
  lastLogin?: string | null;
  isEnabled?: boolean;
  isDeleted?: boolean;
  countryCode?: string | null;
  password?: string | null;
}

/** The accounts of the platform on PostgreSQL (EV-94 V3c, TST-BACK-03). */
describe.skipIf(!url)("UserRepositoryImpl on PostgreSQL", () => {
  let setup: Sequelize;
  let orm: Sequelize;
  let users: UserRepositoryImpl;

  const insert = async (...accounts: Account[]) => {
    for (const account of accounts) {
      await setup.query(
        `INSERT INTO "${SCHEMA}"."user"
           (id, "user", name, email, created_at, last_login, is_enabled,
            is_deleted, country_code, password)
         VALUES (:id, :id, :name, :email, :createdAt, :lastLogin, :isEnabled,
                 :isDeleted, :countryCode, :password)`,
        {
          replacements: {
            createdAt: "2026-01-01T00:00:00Z",
            lastLogin: null,
            isEnabled: true,
            isDeleted: false,
            countryCode: null,
            password: null,
            ...account,
          },
        },
      );
    }
  };

  const list = (fields: UserFilterFields) =>
    users.queryUsers(new RequestModel("tx", new UserFilter(fields)));

  const listed = async (fields: UserFilterFields) => {
    const response = await list(fields);
    return {
      ids: response.data?.map(({ id }) => id),
      total: response.totalCount,
    };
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
    const { UserRepositoryImpl } = await import("./UserRepository.js");
    users = new UserRepositoryImpl();
  });

  beforeEach(async () => {
    await setup.query(
      `TRUNCATE "${SCHEMA}"."user", "${SCHEMA}".user_role, "${SCHEMA}".role,
                "${SCHEMA}".role_permission, "${SCHEMA}".permission,
                "${SCHEMA}".country CASCADE`,
    );
  });

  afterAll(async () => {
    await orm?.close();
    await setup?.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await setup?.close();
  });

  describe("the list", () => {
    beforeEach(async () => {
      await insert(
        { id: "u-ana", name: "Ana Lopez", email: "ana@uni.edu" },
        { id: "u-bruno", name: "Bruno", email: "bruno@Example.org" },
        { id: "u-carla", name: "Carla Ruiz", email: "carla@uni.edu" },
      );
    });

    it("finds a part of the name or of the address, case ignored, and counts what it lists", async () => {
      expect(await listed({ search: "EXAMPLE" })).toEqual({
        ids: ["u-bruno"],
        total: 1,
      });
      expect(await listed({ search: "uni.edu" })).toEqual({
        ids: ["u-ana", "u-carla"],
        total: 2,
      });
      expect(await listed({ name: "RUIZ" })).toEqual({
        ids: ["u-carla"],
        total: 1,
      });
      // Both criteria hold together
      expect(await listed({ search: "uni.edu", name: "ana" })).toEqual({
        ids: ["u-ana"],
        total: 1,
      });
    });

    it("counts every account for an empty search, as it lists them", async () => {
      expect(await listed({ search: "", name: "" })).toEqual({
        ids: ["u-ana", "u-bruno", "u-carla"],
        total: 3,
      });
    });

    it("reads % and _ typed in a search as themselves", async () => {
      await insert(
        { id: "u-pct", name: "100% sure", email: "pct@uni.edu" },
        { id: "u-under", name: "a_b", email: "under@uni.edu" },
        { id: "u-axb", name: "axb", email: "axb@uni.edu" },
      );

      expect(await listed({ search: "100%" })).toEqual({
        ids: ["u-pct"],
        total: 1,
      });
      expect(await listed({ name: "a_b" })).toEqual({
        ids: ["u-under"],
        total: 1,
      });
    });

    it("pages the accounts without losing or repeating one", async () => {
      const first = await list({ pageNumber: 1, pageSize: 2 });
      const second = await list({ pageNumber: 2, pageSize: 2 });

      expect(first.data?.map(({ id }) => id)).toEqual(["u-ana", "u-bruno"]);
      expect(second.data?.map(({ id }) => id)).toEqual(["u-carla"]);
      expect(first.totalCount).toBe(3);
      expect(second.totalCount).toBe(3);
    });

    it("puts the accounts never signed in last, in both directions, and equal ones by id", async () => {
      await setup.query(`TRUNCATE "${SCHEMA}"."user" CASCADE`);
      await insert(
        { id: "u-2", name: "Never", email: "n2@uni.edu" },
        { id: "u-1", name: "Never too", email: "n1@uni.edu" },
        {
          id: "u-old",
          name: "Old",
          email: "old@uni.edu",
          lastLogin: "2026-02-01T00:00:00Z",
        },
        {
          id: "u-new",
          name: "New",
          email: "new@uni.edu",
          lastLogin: "2026-03-01T00:00:00Z",
        },
      );

      expect(
        (await listed({ sortBy: "lastLogin", sortOrder: "asc" })).ids,
      ).toEqual(["u-old", "u-new", "u-1", "u-2"]);
      expect(
        (await listed({ sortBy: "lastLogin", sortOrder: "desc" })).ids,
      ).toEqual(["u-new", "u-old", "u-1", "u-2"]);
    });

    it("shows an address that is not well formed as stored, flagged", async () => {
      await insert({ id: "u-bad", name: "Bad", email: "not an address" });

      const row = (await list({ name: "Bad" })).data?.[0];

      expect(row).toMatchObject({ email: "not an address", emailValid: false });
    });
  });

  describe("an address", () => {
    it("is found trimmed and in any case", async () => {
      await insert({ id: "u-ana", name: "Ana", email: "ana@uni.edu" });

      expect((await users.getUserByEmail("  ANA@Uni.EDU "))?.id).toBe("u-ana");
      expect(await users.getUserByEmail("other@uni.edu")).toBeNull();
    });

    it("belongs to one living account only, case ignored", async () => {
      await insert({ id: "u-ana", name: "Ana", email: "ana@uni.edu" });

      await expect(
        insert({ id: "u-copy", name: "Copy", email: "ANA@uni.edu" }),
      ).rejects.toMatchObject({
        name: "SequelizeUniqueConstraintError",
        parent: { constraint: "user_email_lower_key" },
      });
    });

    it("goes to the living account before a deleted one that kept it", async () => {
      await insert(
        {
          id: "u-gone",
          name: "Gone",
          email: "ana@uni.edu",
          isDeleted: true,
          createdAt: "2025-01-01T00:00:00Z",
        },
        {
          id: "u-ana",
          name: "Ana",
          email: "Ana@uni.edu",
          createdAt: "2026-01-01T00:00:00Z",
        },
      );

      const found = await users.getUserByEmail("ana@uni.edu");

      expect(found).toMatchObject({ id: "u-ana", isDeleted: false });
    });
  });

  describe("the session user", () => {
    it("carries each role and each permission once", async () => {
      await insert({ id: "u-ana", name: "Ana", email: "ana@uni.edu" });
      await setup.query(
        `INSERT INTO "${SCHEMA}".role (name) VALUES ('Admin'), ('Editor');
         INSERT INTO "${SCHEMA}".permission (id, name)
           VALUES (1, 'admin::users::read'), (2, 'admin::roles::read');
         INSERT INTO "${SCHEMA}".role_permission (role_id, permission_id)
           SELECT r.id, p.id FROM "${SCHEMA}".role r, "${SCHEMA}".permission p
            WHERE r.name = 'Admin' OR p.id = 1;
         INSERT INTO "${SCHEMA}".user_role (user_id, role_id)
           SELECT 'u-ana', id FROM "${SCHEMA}".role;`,
      );

      const user = (
        await users.findSessionUser(new RequestModel("tx", "u-ana"))
      ).data;

      expect(user?.roles).toHaveLength(2);
      expect(user?.roles).toEqual(expect.arrayContaining(["Admin", "Editor"]));
      expect(user?.permissions).toHaveLength(2);
      expect(user?.permissions).toEqual(
        expect.arrayContaining(["admin::roles::read", "admin::users::read"]),
      );
    });

    it("is not found when no account has the id", async () => {
      const response = await users.findSessionUser(
        new RequestModel("tx", "u-none"),
      );

      expect(response.errorCode).toBe(DomainErrorCodes.ENTITY_NOT_FOUND);
    });

    it("drops a stored country code that is not one", async () => {
      await insert({
        id: "u-ana",
        name: "Ana",
        email: "ana@uni.edu",
        countryCode: "XYZ",
      });

      const user = (
        await users.findSessionUser(new RequestModel("tx", "u-ana"))
      ).data;

      expect(user?.countryCode).toBeNull();
    });
  });

  describe("the state of an account", () => {
    beforeEach(async () => {
      await insert(
        { id: "u-ana", name: "Ana", email: "ana@uni.edu" },
        { id: "u-bruno", name: "Bruno", email: "bruno@uni.edu" },
      );
    });

    const stateOf = async (id: string) =>
      (await users.queryById(new RequestModel("tx", id))).data;

    it("changes the account named and no other", async () => {
      await users.disableUser(new RequestModel("tx", "u-ana"));
      expect(await stateOf("u-ana")).toMatchObject({ isEnabled: false });
      expect(await stateOf("u-bruno")).toMatchObject({ isEnabled: true });

      await users.enableUser(new RequestModel("tx", "u-ana"));
      await users.deleteUser(new RequestModel("tx", "u-bruno"));
      expect(await stateOf("u-ana")).toMatchObject({
        isEnabled: true,
        isDeleted: false,
      });
      expect(await stateOf("u-bruno")).toMatchObject({ isDeleted: true });
    });

    it("is not found, never a success, for an account that does not exist", async () => {
      for (const change of [
        users.disableUser,
        users.enableUser,
        users.deleteUser,
      ]) {
        const response = await change.call(
          users,
          new RequestModel("tx", "u-none"),
        );
        expect(response.errorCode).toBe(DomainErrorCodes.ENTITY_NOT_FOUND);
      }
    });
  });

  describe("the personal information", () => {
    it("reads and writes the country of the account, with its name", async () => {
      await setup.query(
        `INSERT INTO "${SCHEMA}".country (code, name, latitude, longitude, code3)
         VALUES ('CO', 'Colombia', 4.6, -74.1, 'COL')`,
      );
      await insert(
        { id: "u-ana", name: "Ana", email: "ana@uni.edu" },
        { id: "u-bruno", name: "Bruno", email: "bruno@uni.edu" },
      );

      await users.updatePersonalInformation(
        new RequestModel("tx", new PersonalInformationUpdate("u-ana", "CO")),
      );
      expect(
        (await users.queryById(new RequestModel("tx", "u-ana"))).data,
      ).toMatchObject({ countryCode: "CO", countryName: "Colombia" });
      expect(
        (await users.queryById(new RequestModel("tx", "u-bruno"))).data
          ?.countryCode,
      ).toBeNull();

      await users.updatePersonalInformation(
        new RequestModel("tx", new PersonalInformationUpdate("u-ana", null)),
      );
      expect(
        (await users.queryById(new RequestModel("tx", "u-ana"))).data
          ?.countryCode,
      ).toBeNull();
    });

    it("tells an account with a password from one without", async () => {
      await insert(
        { id: "u-ana", name: "Ana", email: "ana@uni.edu", password: "hash" },
        { id: "u-google", name: "Google", email: "g@uni.edu" },
      );

      expect(await users.hasPassword("u-ana")).toBe(true);
      expect(await users.hasPassword("u-google")).toBe(false);
      expect(await users.hasPassword("u-none")).toBe(false);
    });

    it("returns ENTITY_NOT_FOUND from queryById when the account does not exist", async () => {
      const response = await users.queryById(
        new RequestModel("tx", "u-missing"),
      );

      expect(response.errorCode).toBe(DomainErrorCodes.ENTITY_NOT_FOUND);
      expect(response.message).toBe("User not found.");
      expect(response.data).toBeUndefined();
    });
  });
});
