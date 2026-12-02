import VARIAMOS_ORM from "#src/Infrastructure/VariamosORM.js";
import { UserModel } from "./User.js";
import { UserSignInRepositoryImpl } from "./UserSignInRepository.js";

vi.mock("#src/common/logger.js");

// The Google sign-in reads the country of the account: without one, the
// login page offers the country of the browser first (EV-90)
describe("UserSignInRepositoryImpl.findGoogleAccount", () => {
  const repository = new UserSignInRepositoryImpl({
    hash: vi.fn(),
    compare: vi.fn(),
  } as never);

  const linkedTo = (countryCode: string | null) => {
    vi.spyOn(VARIAMOS_ORM, "query").mockResolvedValue([
      { userId: "u1" },
    ] as never);
    vi.spyOn(UserModel, "findOne").mockResolvedValue({
      id: "u1",
      user: "someone",
      name: "Someone",
      email: "someone@example.com",
      isEnabled: true,
      isDeleted: false,
      countryCode,
    } as never);
  };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ["its country", "CO", "CO"],
    ["no country", null, null],
    // A stored value that is not a code never blocks the sign-in
    ["a value that is not a code", "Colombia", null],
  ])("gives an account with %s", async (_, stored, expected) => {
    linkedTo(stored);

    const account = await repository.findGoogleAccount("google-sub");

    expect(account?.id).toBe("u1");
    expect(account?.countryCode).toBe(expected);
  });

  it("gives null for a Google identity linked to no account", async () => {
    vi.spyOn(VARIAMOS_ORM, "query").mockResolvedValue([] as never);

    expect(await repository.findGoogleAccount("google-sub")).toBeNull();
  });
});

describe("UserSignInRepositoryImpl.linkGoogleIdentity (AUTH-07)", () => {
  const repository = new UserSignInRepositoryImpl({
    hash: vi.fn(),
    compare: vi.fn(),
  } as never);
  const transaction = { id: "t" };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("links without touching the password", async () => {
    const query = vi
      .spyOn(VARIAMOS_ORM, "query")
      .mockResolvedValue([[], 0] as never);
    const open = vi.spyOn(VARIAMOS_ORM, "transaction");

    await repository.linkGoogleIdentity("u1", "google-sub");

    expect(open).not.toHaveBeenCalled();
    expect(query).toHaveBeenCalledOnce();
    expect(query.mock.calls[0]?.[0]).toContain("user_google_identity");
  });

  it("links and removes the unused password in one transaction, only if unchanged", async () => {
    const query = vi
      .spyOn(VARIAMOS_ORM, "query")
      .mockResolvedValue([[], 0] as never);
    vi.spyOn(VARIAMOS_ORM, "transaction").mockImplementation(((
      work: (t: unknown) => Promise<unknown>,
    ) => work(transaction)) as never);

    await repository.linkGoogleIdentity("u1", "google-sub", "old-hash");

    const calls = query.mock.calls as [string, Record<string, unknown>][];
    expect(calls).toHaveLength(2);
    expect(calls[0]?.[1]).toMatchObject({ transaction });
    const [sql, options] = calls[1] ?? [];
    expect(sql).toContain('SET "password" = NULL');
    // Compared as text: user.id is text in production (ADR-0094)
    expect(sql).toContain('"id"::text = :userId');
    expect(sql).toContain('"password" = :unusedPasswordHash');
    expect(options).toEqual({
      replacements: { userId: "u1", unusedPasswordHash: "old-hash" },
      transaction,
    });
  });
});
