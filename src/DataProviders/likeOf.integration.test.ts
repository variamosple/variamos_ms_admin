import { DataTypes, Op, QueryTypes, Sequelize } from "sequelize";
import { likeOf } from "./likeOf.js";

// Needs a disposable PostgreSQL, as the migration tests do:
//   MIGRATIONS_TEST_DATABASE_URL=postgres://postgres:pg@localhost:55432/postgres npm test
const url = process.env.MIGRATIONS_TEST_DATABASE_URL;
const SCHEMA = "t_like_of";

describe.skipIf(!url)("likeOf on PostgreSQL (INF-07)", () => {
  let sequelize: Sequelize;
  const names = ["user_role", "user-role", "100% sure", "100 sure"];

  beforeAll(async () => {
    sequelize = new Sequelize(url as string, { logging: false });
    await sequelize.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await sequelize.query(`CREATE SCHEMA "${SCHEMA}"`);
    await sequelize.query(`CREATE TABLE "${SCHEMA}"."item" ("name" text)`);
    const values = names.map((_, i) => `(:n${i})`).join(", ");
    await sequelize.query(
      `INSERT INTO "${SCHEMA}"."item" ("name") VALUES ${values}`,
      { replacements: Object.fromEntries(names.map((n, i) => [`n${i}`, n])) },
    );
  });

  afterAll(async () => {
    await sequelize.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await sequelize.close();
  });

  it.each([
    ["USER_", ["user_role"]],
    ["0%", ["100% sure"]],
    ["%", ["100% sure"]],
  ])("finds %j literally in raw SQL", async (typed, found) => {
    const rows = await sequelize.query<{ name: string }>(
      `SELECT "name" FROM "${SCHEMA}"."item" WHERE "name" ILIKE :like ORDER BY 1`,
      { replacements: { like: likeOf(typed) }, type: QueryTypes.SELECT },
    );

    expect(rows.map((row) => row.name)).toEqual(found);
  });

  it("finds it literally through a model", async () => {
    const Item = sequelize.define(
      "item",
      { name: { type: DataTypes.TEXT, primaryKey: true } },
      { schema: SCHEMA, tableName: "item", timestamps: false },
    );

    const rows = await Item.findAll({
      where: { name: { [Op.iLike]: likeOf("r_r") } },
    });

    expect(rows.map((row) => row.get("name"))).toEqual(["user_role"]);
  });
});
