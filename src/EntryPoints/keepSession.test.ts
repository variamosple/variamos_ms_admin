import { createJwt, validateToken } from "@variamosple/variamos-security";
import type { Request, Response } from "express";
import { mock } from "vitest-mock-extended";
import { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import { User } from "#src/Domain/User/Entity/User.js";
import type { UserQueryUseCase } from "#src/Domain/User/UseCase/UserQueryUseCase.js";
import { sessionKeeper } from "./keepSession.js";

vi.mock("@variamosple/variamos-security", async (importActual) => ({
  ...(await importActual<typeof import("@variamosple/variamos-security")>()),
  createJwt: vi.fn(),
  validateToken: vi.fn(),
}));

/** The browser that changed its own password keeps its session (EV-163). */
describe("sessionKeeper", () => {
  const accounts = mock<Pick<UserQueryUseCase, "sessionUser">>();
  const keep = sessionKeeper({
    userQueryUseCase: accounts,
    cookieOptions: () => ({ httpOnly: true }),
  });
  const req = {
    cookies: { authToken: "old" },
    headers: {},
  } as unknown as Request;
  const res = () => ({ cookie: vi.fn() }) as unknown as Response;
  const ada = User.builder()
    .setId("ada")
    .setName("Ada")
    .setUser("ada")
    .setEmail("ada@example.com")
    .build();

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(validateToken).mockResolvedValue({
      data: {
        sub: "ada",
        name: "Ada",
        userName: "ada",
        email: "ada@example.com",
        aud: ["variamos-platform", "admin.example.com"],
      },
    } as never);
    accounts.sessionUser.mockResolvedValue(
      new ResponseModel<User>("t").withResponse(ada),
    );
    vi.mocked(createJwt).mockResolvedValue("new-token");
  });

  it("sets a new token for the same host, as a new sign-in", async () => {
    const answer = res();

    expect(await keep(req, answer)).toBe(true);
    expect(createJwt).toHaveBeenCalledWith(
      expect.objectContaining({ id: "ada" }),
      "admin.example.com",
      { authTime: undefined },
    );
    expect(answer.cookie).toHaveBeenCalledWith("authToken", "new-token", {
      httpOnly: true,
    });
  });

  it("sets nothing without a valid session", async () => {
    vi.mocked(validateToken).mockResolvedValue({ errorCode: 401 } as never);
    const answer = res();

    expect(await keep(req, answer)).toBe(false);
    expect(answer.cookie).not.toHaveBeenCalled();
  });

  it("sets nothing for an account closed since", async () => {
    accounts.sessionUser.mockResolvedValue(
      new ResponseModel<User>("t").withError(
        DomainErrorCodes.INVALID_INPUT,
        "closed",
      ),
    );
    const answer = res();

    expect(await keep(req, answer)).toBe(false);
    expect(answer.cookie).not.toHaveBeenCalled();
  });

  it("does not fail the change when the token cannot be signed", async () => {
    vi.mocked(createJwt).mockRejectedValue(new Error("no key"));
    const answer = res();

    expect(await keep(req, answer)).toBe(false);
    expect(answer.cookie).not.toHaveBeenCalled();
  });
});
