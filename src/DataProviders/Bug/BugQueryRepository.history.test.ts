import { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import { BugLogModel } from "./BugLog.js";
import { BugQueryRepositoryImpl } from "./BugQueryRepository.js";

/**
 * The history of a bug is open to bugs::query: it names who changed the
 * bug, never their address (EV-145, MET-11).
 */
describe("BugQueryRepositoryImpl history", () => {
  const repository = new BugQueryRepositoryImpl();

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("reads the name of each operator, not the address", async () => {
    const findAll = vi.spyOn(BugLogModel, "findAll").mockResolvedValue([
      {
        id: 1,
        action: "create",
        bugId: "b1",
        operatorId: "u1",
        createdAt: new Date("2026-12-01T10:00:00Z"),
        changedBy: { id: "u1", name: "Ana", email: "ana@example.com" },
      },
    ] as never);

    const res = await repository.queryHistory(new RequestModel("tx", "b1"));

    const include = findAll.mock.calls[0]?.[0]?.include as {
      attributes: string[];
    }[];
    expect(include[0]?.attributes).not.toContain("email");
    expect(res.data?.[0]?.changedBy).toEqual({ id: "u1", name: "Ana" });
  });
});
