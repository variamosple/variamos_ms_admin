import { readFileSync } from "node:fs";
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
import { TOP_PERMISSION } from "#src/Domain/AccessControl/AccessHierarchyUseCase.js";
import { runMigrations } from "#src/Infrastructure/database/Migrations/Migrator.js";
import type { SecurityAlertRecipientRepository } from "./SecurityAlertRecipientRepository.js";

// Needs a disposable PostgreSQL, as the migration tests:
//   MIGRATIONS_TEST_DATABASE_URL=postgres://postgres:pg@localhost:55432/postgres npm test
const url = process.env.MIGRATIONS_TEST_DATABASE_URL;
const SCHEMA = "t_security_alert_recipient";

const productionSchema = () =>
  readFileSync(
    new URL(
      "../../Infrastructure/database/Migrations/fixtures/production-schema-2026-12-13.sql",
      import.meta.url,
    ),
    "utf8",
  ).replaceAll("variamos.", `"${SCHEMA}".`);

const TOP = TOP_PERMISSION;

/**
 * The recipients of the security alerts on PostgreSQL (EV-94 V3c,
 * TST-BACK-03, T-24): the active accounts holding the permission through a
 * role, each once.
 */
describe.skipIf(!url)("SecurityAlertRecipientRepository on PostgreSQL", () => {
  let setup: Sequelize;
  let orm: Sequelize;
  let recipients: SecurityAlertRecipientRepository;

  const insertId = async (sql: string, name: string) => {
    const [row] = await setup.query<{ id: number }>(sql, {
      replacements: { name },
      type: QueryTypes.SELECT,
    });
    return row?.id ?? 0;
  };
  const addRole = (name: string) =>
    insertId(
      `INSERT INTO "${SCHEMA}".role (name) VALUES (:name) RETURNING id`,
      name,
    );
  const addPermission = (name: string) =>
    insertId(
      `INSERT INTO "${SCHEMA}".permission (name) VALUES (:name) RETURNING id`,
      name,
    );

  const addAccount = (
    id: string,
    state: { enabled?: boolean; deleted?: boolean } = {},
  ) =>
    setup.query(
      `INSERT INTO "${SCHEMA}"."user"
              (id, "user", name, email, is_enabled, is_deleted)
       VALUES (:id, :id, :id, :id || '@uni.edu', :enabled, :deleted)`,
      {
        replacements: {
          id,
          enabled: state.enabled ?? true,
          deleted: state.deleted ?? false,
        },
      },
    );

  const grant = (roleId: number, permissionId: number) =>
    setup.query(
      `INSERT INTO "${SCHEMA}".role_permission (role_id, permission_id)
       VALUES (:roleId, :permissionId)`,
      { replacements: { roleId, permissionId } },
    );

  const assign = (userId: string, roleId: number) =>
    setup.query(
      `INSERT INTO "${SCHEMA}".user_role (user_id, role_id)
       VALUES (:userId, :roleId)`,
      { replacements: { userId, roleId } },
    );

  const listed = async () =>
    (await recipients.list())
      .map(({ userId, email }) => `${userId} ${email}`)
      .sort();

  let owner: number;
  let auditor: number;
  let teacher: number;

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
    const { SecurityAlertRecipientRepository } = await import(
      "./SecurityAlertRecipientRepository.js"
    );
    recipients = new SecurityAlertRecipientRepository(TOP);
  });

  beforeEach(async () => {
    await setup.query(
      `DELETE FROM "${SCHEMA}".configurations
        WHERE key = 'security.roles.sign_up_role_ids';
       TRUNCATE "${SCHEMA}"."user", "${SCHEMA}".role, "${SCHEMA}".user_role,
                "${SCHEMA}".role_permission, "${SCHEMA}".permission CASCADE`,
    );
    const top = await addPermission(TOP);
    const query = await addPermission("users::query");
    owner = await addRole("Owner");
    auditor = await addRole("Auditor");
    teacher = await addRole("Teacher");
    await grant(owner, top);
    await grant(owner, query);
    await grant(auditor, top);
    await grant(teacher, query);
    for (const id of ["u-ana", "u-bruno", "u-teacher"]) await addAccount(id);
    await addAccount("u-off", { enabled: false });
    await addAccount("u-gone", { deleted: true });
  });

  afterAll(async () => {
    await orm?.close();
    await setup?.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await setup?.close();
  });

  it("lists the active holders of the permission with their address", async () => {
    await assign("u-ana", owner);
    await assign("u-bruno", auditor);
    await assign("u-teacher", teacher);

    expect(await listed()).toEqual([
      "u-ana u-ana@uni.edu",
      "u-bruno u-bruno@uni.edu",
    ]);
  });

  it("names an account holding it through several roles once", async () => {
    await assign("u-ana", owner);
    await assign("u-ana", auditor);

    expect(await listed()).toEqual(["u-ana u-ana@uni.edu"]);
  });

  it("leaves out disabled and deleted accounts", async () => {
    await assign("u-ana", owner);
    await assign("u-off", owner);
    await assign("u-gone", auditor);

    expect(await listed()).toEqual(["u-ana u-ana@uni.edu"]);
  });

  it("reads the permission by its exact name, nothing close to it", async () => {
    await assign("u-teacher", teacher);
    await addPermission(`admin::${TOP}`);

    expect(await listed()).toEqual([]);
  });

  it("is empty when nobody holds the permission, or it does not exist", async () => {
    expect(await recipients.list()).toEqual([]);

    await setup.query(`TRUNCATE "${SCHEMA}".permission CASCADE`);
    await assign("u-ana", owner);
    expect(await recipients.list()).toEqual([]);
  });

  it("follows a role that loses the permission at once", async () => {
    await assign("u-ana", auditor);
    expect(await listed()).toEqual(["u-ana u-ana@uni.edu"]);

    await setup.query(
      `DELETE FROM "${SCHEMA}".role_permission WHERE role_id = :auditor`,
      { replacements: { auditor } },
    );
    expect(await listed()).toEqual([]);
  });
});
