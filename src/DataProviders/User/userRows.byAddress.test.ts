import VARIAMOS_ORM from "#src/Infrastructure/VariamosORM.js";
import { UserModel } from "./User.js";
import { byAddress } from "./userRows.js";

vi.mock("#src/common/logger.js");

// The query sent to PostgreSQL, read without a database (EV-146 lot 1)
describe("byAddress", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const sqlOf = async (email: string) => {
    const query = vi
      .spyOn(VARIAMOS_ORM, "query")
      .mockResolvedValue([] as never);
    await UserModel.findOne(byAddress(email));
    return String(query.mock.calls[0]?.[0]);
  };

  it("compares the address cleaned with lower(email), as the unique index reads it", async () => {
    const sql = await sqlOf("  Someone@Example.COM ");

    expect(sql).toContain(`lower("email") = 'someone@example.com'`);
  });

  it("reads a living account before a deleted one that kept the address", async () => {
    const sql = await sqlOf("someone@example.com");

    // The aliases of the selected columns, which PostgreSQL accepts there
    expect(sql).toContain(`ORDER BY "isDeleted" ASC, "createdAt" ASC LIMIT 1`);
  });
});
