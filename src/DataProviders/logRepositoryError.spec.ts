import logger from "#src/common/logger.js";
import { logRepositoryError } from "./logRepositoryError.js";

describe("logRepositoryError", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("logs context, error name and database error code without SQL or values", () => {
    const errSpy = vi.spyOn(logger, "err").mockImplementation(() => {});
    const error = Object.assign(
      new Error(
        "duplicate key value violates unique constraint alice@secret.test",
      ),
      {
        name: "SequelizeUniqueConstraintError",
        sql: "INSERT INTO users VALUES ('alice@secret.test', '$2b$12$hash')",
        parameters: ["alice@secret.test", "$2b$12$hash"],
        parent: {
          code: "23505",
          detail: "Key (email)=(alice@secret.test) already exists.",
        },
      },
    );

    logRepositoryError("UserRepository.signUp", error);

    expect(errSpy).toHaveBeenCalledWith(
      "UserRepository.signUp: SequelizeUniqueConstraintError (code: 23505)",
    );
    const logged = String(errSpy.mock.calls[0]?.[0]);
    expect(logged).not.toContain("alice@secret.test");
    expect(logged).not.toContain("$2b$12$hash");
    expect(logged).not.toContain("INSERT INTO");
  });

  it("logs only the type when a raw secret string is thrown", () => {
    const errSpy = vi.spyOn(logger, "err").mockImplementation(() => {});

    logRepositoryError("UserRepository.queryById", "super-secret-token");

    expect(errSpy).toHaveBeenCalledWith(
      "UserRepository.queryById: Non-error value thrown (string)",
    );
    expect(String(errSpy.mock.calls[0]?.[0])).not.toContain(
      "super-secret-token",
    );
  });
});
