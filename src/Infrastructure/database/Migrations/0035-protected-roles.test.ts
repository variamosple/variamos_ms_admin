import type { Sequelize } from "sequelize";
import { protectedRoles } from "./0035-protected-roles.js";

vi.mock("#src/common/logger.js");

// The queries of the migration, answered as a schema with or without roles
function fakeSequelize(roles: { table: boolean; guest: number | null }) {
  const inserted: Record<string, unknown>[] = [];
  const query = vi.fn(
    async (
      sql: string,
      options?: { replacements?: Record<string, unknown> },
    ) => {
      if (sql.includes("to_regclass")) return [{ exists: roles.table }];
      if (sql.includes('min("id")')) return [{ id: roles.guest }];
      inserted.push(options?.replacements ?? {});
      return [{ key: options?.replacements?.key }];
    },
  );
  const sequelize = {
    query,
    transaction: async (work: (t: object) => Promise<void>) => work({}),
  } as unknown as Sequelize;
  return { sequelize, inserted, query };
}

const run = (sequelize: Sequelize) =>
  protectedRoles.up({
    name: protectedRoles.name,
    context: { sequelize, schema: "custom" },
  });

describe("protected roles migration (0035, EV-144 lot 2)", () => {
  it("names the guest role found by name and the sign-up roles, read-only", async () => {
    const { sequelize, inserted, query } = fakeSequelize({
      table: true,
      guest: 4,
    });

    await run(sequelize);

    expect(query.mock.calls[1]?.[0]).toContain(
      `FROM "custom"."role"\n      WHERE lower("name") = 'guest'`,
    );
    expect(
      inserted.map(({ key, value, type, category, readOnly }) => ({
        key,
        value,
        type,
        category,
        readOnly,
      })),
    ).toEqual([
      {
        key: "security.roles.guest_role_id",
        value: "4",
        type: "number",
        category: "security",
        readOnly: true,
      },
      {
        key: "security.roles.sign_up_role_ids",
        value: "[2,3]",
        type: "array",
        category: "security",
        readOnly: true,
      },
    ]);
  });

  it.each([
    ["no role table", { table: false, guest: 4 }],
    ["no role named guest", { table: true, guest: null }],
  ])("names no guest role with %s", async (_label, roles) => {
    const { sequelize, inserted } = fakeSequelize(roles);

    await run(sequelize);

    expect(inserted[0]).toMatchObject({ value: "0" });
  });

  it("cannot be reverted", async () => {
    const { sequelize } = fakeSequelize({ table: true, guest: 4 });

    await expect(
      protectedRoles.down?.({
        name: protectedRoles.name,
        context: { sequelize, schema: "custom" },
      }),
    ).rejects.toThrow("cannot be reverted");
  });
});
