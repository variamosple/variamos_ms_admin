import express from "express";
import supertest from "supertest";
import { mock } from "vitest-mock-extended";
import HttpStatusCodes from "#src/common/HttpStatusCodes.js";
import logger from "#src/common/logger.js";
import {
  Configuration,
  ConfigurationKey,
} from "#src/Domain/Configuration/Entity/Configuration.js";
import type { IConfigurationRepository } from "#src/Domain/Configuration/Repository/IConfigurationRepository.js";
import { ConfigurationUseCase } from "#src/Domain/Configuration/UseCase/ConfigurationUseCase.js";
import { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import type { Menu } from "#src/Domain/Menu/Entity/Menu.js";
import {
  type ConfigurationResponseDto,
  createConfigurationRouter,
} from "./ConfigurationRouter.js";
import type { AccessGuard } from "./requireAccess.js";

interface MenuApiResponse {
  data: Menu;
}

// Mock security permission helper
vi.mock("@variamosple/variamos-security", () => ({
  hasPermissions:
    () =>
    (
      _req: express.Request,
      _res: express.Response,
      next: express.NextFunction,
    ) => {
      next();
    },
}));

import type { IConfigEventPublisher } from "#src/Domain/Configuration/Event/IConfigEventPublisher.js";

// The activity journal is checked by its own tests (T-24)
const activityJournal = { record: vi.fn().mockResolvedValue(undefined) };
// The hierarchy is tested on its own; here, every operation is allowed
const allowAll: AccessGuard = {
  authorize: async () => new ResponseModel<void>("authorizeAccess"),
};

describe("ConfigurationRouter Integration Tests", () => {
  let app: express.Application;
  let mockUseCase: ConfigurationUseCase;
  let mockRepo: IConfigurationRepository;
  let mockPublisher: IConfigEventPublisher;
  // Whether the menu points to the local sites, given to the router
  let development = false;

  beforeAll(() => {
    app = express();
    app.use(express.json());
    mockRepo = mock<IConfigurationRepository>();
    mockPublisher = mock<IConfigEventPublisher>();
    mockUseCase = new ConfigurationUseCase(
      mockRepo,
      mockPublisher,
      activityJournal,
    );
    app.use(
      "/v1/configurations",
      createConfigurationRouter(mockUseCase, () => development, allowAll),
    );
  });

  // Some tests set development: each one starts from production (EV-94)
  beforeEach(() => {
    development = false;
  });

  describe("GET /v1/configurations/menu", () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("should return 200 and the configurations menu (default / production)", async () => {
      const response = await supertest(app).get("/v1/configurations/menu");

      expect(response.status).toBe(HttpStatusCodes.OK);
      const body = response.body as MenuApiResponse;
      expect(response.body.transactionId).toBe("getMenu");
      expect(body.data).toBeDefined();
      expect(body.data.items).toBeDefined();
      expect(body.data.items.length).toBeGreaterThan(0);

      const adminItem = body.data.items.find((item) => item.title === "Admin");
      expect(adminItem?.location).toBe(
        "https://app.variamos.com/variamos_admin/",
      );
    });

    it("shows the Admin entry to whoever may open one of its pages (EV-96)", async () => {
      const response = await supertest(app).get("/v1/configurations/menu");

      const { items, subMenu } = (response.body as MenuApiResponse).data;
      const adminEntry = items.find((item) => item.title === "Admin");
      const adminPages = subMenu.find(
        (menu) => menu.accessibleFrom === "/variamos_admin/",
      );
      const pagePermissions = new Set(
        adminPages?.items.flatMap((page) => page.allowedPermissions ?? []),
      );
      expect(new Set(adminEntry?.allowedPermissions)).toEqual(pagePermissions);
      // The pages that the former list left out
      expect(adminEntry?.allowedPermissions).toEqual(
        expect.arrayContaining([
          "admin::languages::query",
          "admin::projects::query",
          "admin::models::query",
          "admin::notifications::dispatch",
          "activity-logs::query",
        ]),
      );
    });

    // The header bell of @variamosple/variamos-components is a button named
    // "Notifications": an entry of the same name could not be told apart
    // from it by a screen reader.
    it("names the page that sends notifications apart from the header bell", async () => {
      const response = await supertest(app).get("/v1/configurations/menu");

      const { subMenu } = (response.body as MenuApiResponse).data;
      const adminPages = subMenu.find(
        (menu) => menu.accessibleFrom === "/variamos_admin/",
      );
      const titles = adminPages?.items.map((page) => page.title);
      expect(titles).not.toContain("Notifications");
      expect(
        adminPages?.items.find(
          (page) => page.location === "/admin/notifications",
        )?.title,
      ).toBe("Send notifications");
    });

    it("should rewrite URLs to localhost in development environment", async () => {
      development = true;

      const response = await supertest(app).get("/v1/configurations/menu");

      expect(response.status).toBe(HttpStatusCodes.OK);
      const body = response.body as MenuApiResponse;

      const homeItem = body.data.items.find((item) => item.title === "Home");
      expect(homeItem?.location).toBe("http://localhost:3000/");

      const adminItem = body.data.items.find((item) => item.title === "Admin");
      expect(adminItem?.location).toBe("http://localhost:3000/variamos_admin/");
    });

    it("should rewrite Admin location and options location when referer has /variamos_admin/ in non-development env", async () => {
      development = false;

      const response = await supertest(app)
        .get("/v1/configurations/menu")
        .set("Referer", "https://app.variamos.com/variamos_admin/some-subpage");

      expect(response.status).toBe(HttpStatusCodes.OK);
      const body = response.body as MenuApiResponse;

      const adminItem = body.data.items.find((item) => item.title === "Admin");
      expect(adminItem?.location).toBe("/variamos_admin/#/");

      const myAccountOption = body.data.options.find(
        (opt) => opt.title === "My account",
      );
      expect(myAccountOption?.location).toBe("/variamos_admin/#/my-account");
    });

    const myAccountFrom = async (referer?: string) => {
      const request = supertest(app).get("/v1/configurations/menu");
      const response = await (referer
        ? request.set("Referer", referer)
        : request);
      const body = response.body as MenuApiResponse;
      return body.data.options.find((opt) => opt.title === "My account")
        ?.location;
    };

    it.each([
      ["PLE", "https://app.variamos.com/"],
      ["Languages", "https://app.variamos.com/variamos_languages/"],
      ["no referer", undefined],
    ])("opens My account in the admin from %s", async (_from, referer) => {
      development = false;

      expect(await myAccountFrom(referer)).toBe(
        "https://app.variamos.com/variamos_admin/#/my-account",
      );
    });

    // The contract with the shared header of variamos-components: it opens
    // the bug form for an option that ends with "#report-bug" (EV-40). A
    // different string would send the admin to a page that does not exist.
    it.each([
      ["PLE", "/", false],
      ["Languages", "/variamos_languages/", false],
      ["the admin", "/variamos_admin/", false],
      ["the admin in development", "/variamos_admin/", true],
    ])("serves the bug report option to %s", async (_from, basePath, dev) => {
      development = dev;

      const response = await supertest(app).get("/v1/configurations/menu");

      const { options } = (response.body as MenuApiResponse).data;
      const reportOptions = options.filter(
        (opt) =>
          opt.accessibleFrom === basePath && opt.title === "Report a problem",
      );
      expect(reportOptions).toHaveLength(1);
      expect(reportOptions[0]?.location).toBe("#report-bug");
      expect(reportOptions[0]?.target).toBe("sameWindow");
    });

    it("points My account to the local admin in development", async () => {
      development = true;

      expect(await myAccountFrom("http://localhost:3000/")).toBe(
        "http://localhost:3000/variamos_admin/#/my-account",
      );
      expect(await myAccountFrom("http://localhost:3000/variamos_admin/")).toBe(
        "/variamos_admin/#/my-account",
      );
    });

    it("should handle missing items, Admin item, or My Account option (branch coverage)", async () => {
      // The copy of the menu, replaced by a menu with parts missing
      vi.spyOn(globalThis, "structuredClone").mockReturnValueOnce({
        options: [],
      });

      const response = await supertest(app)
        .get("/v1/configurations/menu")
        .set("Referer", "https://app.variamos.com/variamos_admin/some-subpage");

      expect(response.status).toBe(HttpStatusCodes.OK);
      expect(response.body.data.items).toBeUndefined();

      vi.spyOn(globalThis, "structuredClone").mockReturnValueOnce({
        items: [{ title: "Home", location: "url" }],
        options: [{ title: "My account", location: "url" }],
      });

      const response2 = await supertest(app)
        .get("/v1/configurations/menu")
        .set("Referer", "https://app.variamos.com/variamos_admin/some-subpage");

      expect(response2.status).toBe(HttpStatusCodes.OK);
    });
  });

  describe("GET /v1/configurations/public (EV-87 lot 2)", () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("gives the site name, and nothing else, without signing in", async () => {
      vi.spyOn(mockUseCase, "getSiteName").mockResolvedValue("VariaMos Lab");

      const response = await supertest(app).get("/v1/configurations/public");

      expect(response.status).toBe(HttpStatusCodes.OK);
      expect(response.body.transactionId).toBe("getPublicSettings");
      expect(response.body.data).toEqual({ siteName: "VariaMos Lab" });
    });

    it("answers 500 when reading the name fails unexpectedly", async () => {
      const loggerSpy = vi.spyOn(logger, "err").mockImplementation(() => {});
      vi.spyOn(mockUseCase, "getSiteName").mockRejectedValue(
        new Error("Unexpected error"),
      );

      const response = await supertest(app).get("/v1/configurations/public");

      expect(response.status).toBe(HttpStatusCodes.INTERNAL_SERVER_ERROR);
      expect(response.body.errorCode).toBe(DomainErrorCodes.SYSTEM_ERROR);
      expect(loggerSpy).toHaveBeenCalledWith(
        expect.stringContaining("Error: Unexpected error"),
      );
    });
  });

  describe("GET /v1/configurations (query configurations)", () => {
    it("should return a list of configurations and mask secret values", async () => {
      const secretConfig = Configuration.builder()
        .setKey(new ConfigurationKey("notification.smtp.password"))
        .setValue("smtp-pass-123")
        .setType("string")
        .setCategory("notification")
        .setIsSecret(true)
        .setTargetServices(["variamos_ms_notifications"])
        .build();

      const publicConfig = Configuration.builder()
        .setKey(new ConfigurationKey("general.default_language"))
        .setValue("en")
        .setType("string")
        .setCategory("general")
        .setIsSecret(false)
        .setTargetServices(["all"])
        .build();

      vi.spyOn(mockUseCase, "queryConfigurations").mockResolvedValue(
        new ResponseModel<Configuration[]>("queryConfigurations").withResponse([
          secretConfig,
          publicConfig,
        ]),
      );

      const response = await supertest(app).get("/v1/configurations");

      expect(response.status).toBe(HttpStatusCodes.OK);
      const data = response.body.data as ConfigurationResponseDto[];
      expect(data).toHaveLength(2);

      // Verify secret masking
      const secretItem = data.find(
        (c: ConfigurationResponseDto) => c.key === "notification.smtp.password",
      );
      expect(secretItem?.value).toBe("********");

      // Verify public config and all its mapped properties (kills ObjectLiteral mutant)
      const publicItem = data.find(
        (c: ConfigurationResponseDto) => c.key === "general.default_language",
      );
      expect(publicItem).toEqual({
        id: undefined,
        key: "general.default_language",
        value: "en",
        type: "string",
        category: "general",
        requiresMfa: false,
        isSecret: false,
        environmentScope: "all",
        isReadOnly: false,
        isApplied: false,
        targetServices: ["all"],
        description: undefined,
        updatedBy: undefined,
        createdAt: undefined,
        updatedAt: undefined,
      });
    });

    it("says which keys are applied by the code", async () => {
      const build = (key: string) =>
        Configuration.builder()
          .setKey(new ConfigurationKey(key))
          .setValue(12)
          .setType("number")
          .setCategory("security")
          .setTargetServices(["all"])
          .build();
      vi.spyOn(mockUseCase, "queryConfigurations").mockResolvedValue(
        new ResponseModel<Configuration[]>("queryConfigurations").withResponse([
          build("security.password.min_length"),
          build("security.cookie.max_age"),
        ]),
      );

      const response = await supertest(app).get("/v1/configurations");

      expect(
        response.body.data.map((c: { key: string; isApplied: boolean }) => [
          c.key,
          c.isApplied,
        ]),
      ).toEqual([
        ["security.password.min_length", true],
        ["security.cookie.max_age", false],
      ]);
      expect(response.body.data[0].accepts).toEqual({
        text: "a whole number of characters from 8 to 64",
        min: 8,
        max: 64,
        unit: "characters",
      });
      expect(response.body.data[1]).not.toHaveProperty("accepts");
      // A setting users notice comes with the announcement its value suggests
      expect(response.body.data[0].announcement).toEqual({
        title: "Password rules updated",
        body: "Passwords must now have at least 12 characters.",
        note: "The rules apply when you next choose a password; your current password keeps working.",
      });
      expect(response.body.data[1]).not.toHaveProperty("announcement");
    });

    it("should cover false branch when queryConfigurations returns no data", async () => {
      vi.spyOn(mockUseCase, "queryConfigurations").mockResolvedValue(
        new ResponseModel<Configuration[]>("queryConfigurations").withError(
          DomainErrorCodes.UNAUTHORIZED_ACCESS,
          "Unauthorized",
        ),
      );

      const response = await supertest(app).get("/v1/configurations");

      expect(response.status).toBe(HttpStatusCodes.UNAUTHORIZED);
      expect(response.body.data).toBeUndefined();
    });
  });

  describe("PUT /v1/configurations/:key (update configuration)", () => {
    it("should return 403 FORBIDDEN when UseCase returns MFA_REQUIRED", async () => {
      vi.spyOn(mockUseCase, "updateConfiguration").mockResolvedValue(
        new ResponseModel<Configuration>("updateConfiguration").withError(
          DomainErrorCodes.MFA_REQUIRED,
          "MFA validation required",
        ),
      );

      const response = await supertest(app)
        .put("/v1/configurations/security.password.min_length")
        .send({ value: 14 });

      expect(response.status).toBe(HttpStatusCodes.FORBIDDEN);
      expect(response.body.errorCode).toBe(DomainErrorCodes.MFA_REQUIRED);
    });

    it("does not pass a client-sent MFA flag to the use case", async () => {
      const update = vi
        .spyOn(mockUseCase, "updateConfiguration")
        .mockResolvedValue(
          new ResponseModel<Configuration>("updateConfiguration").withError(
            DomainErrorCodes.MFA_REQUIRED,
            "MFA validation required",
          ),
        );

      const response = await supertest(app)
        .put("/v1/configurations/security.password.min_length")
        .send({ value: 14, isMfaVerified: true });

      expect(response.status).toBe(HttpStatusCodes.FORBIDDEN);
      expect(update.mock.calls[0]?.[0].data).not.toHaveProperty(
        "isMfaVerified",
      );
    });

    it("should return 200 OK and updated configuration on success", async () => {
      const updatedConfig = Configuration.builder()
        .setKey(new ConfigurationKey("general.site_name"))
        .setValue("New VariaMos Site")
        .setType("string")
        .setCategory("general")
        .setTargetServices(["all"])
        .build();

      vi.spyOn(mockUseCase, "updateConfiguration").mockResolvedValue(
        new ResponseModel<Configuration>("updateConfiguration").withResponse(
          updatedConfig,
        ),
      );

      const response = await supertest(app)
        .put("/v1/configurations/general.site_name")
        .send({ value: "New VariaMos Site" });

      expect(response.status).toBe(HttpStatusCodes.OK);
      expect(response.body.data.value).toBe("New VariaMos Site");
    });

    it("should return 500 INTERNAL_SERVER_ERROR when UseCase throws exception on update", async () => {
      const loggerSpy = vi.spyOn(logger, "err").mockImplementation(() => {});
      vi.spyOn(mockUseCase, "updateConfiguration").mockRejectedValue(
        new Error("Unexpected error"),
      );

      const response = await supertest(app)
        .put("/v1/configurations/general.site_name")
        .send({ value: "New VariaMos Site" });

      expect(response.status).toBe(HttpStatusCodes.INTERNAL_SERVER_ERROR);
      expect(response.body.errorCode).toBe(DomainErrorCodes.SYSTEM_ERROR);
      expect(loggerSpy).toHaveBeenCalledWith(
        expect.stringContaining("Error: Unexpected error"),
      );
    });
  });

  describe("POST /v1/configurations (EV-18 lot C.3)", () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("answers 201 with the new setting, the admin service by default", async () => {
      const create = vi
        .spyOn(mockUseCase, "createConfiguration")
        .mockResolvedValue(
          new ResponseModel<Configuration>("createConfiguration").withResponse(
            Configuration.builder()
              .setKey(new ConfigurationKey("general.motd"))
              .setValue("Hello")
              .setType("string")
              .setCategory("general")
              .setTargetServices(["variamos_ms_admin"])
              .build(),
          ),
        );

      const response = await supertest(app).post("/v1/configurations").send({
        key: "general.motd",
        value: "Hello",
        type: "string",
        category: "general",
      });

      expect(response.status).toBe(HttpStatusCodes.CREATED);
      expect(response.body.data.key).toBe("general.motd");
      expect(create.mock.calls[0]?.[0].data).toMatchObject({
        isSecret: false,
        environmentScope: "all",
        targetServices: ["variamos_ms_admin"],
      });
    });

    it("answers 409 for a key already taken", async () => {
      vi.spyOn(mockUseCase, "createConfiguration").mockResolvedValue(
        new ResponseModel<Configuration>("createConfiguration").withError(
          DomainErrorCodes.DUPLICATE_ENTITY,
          "Configuration with key 'general.motd' already exists.",
        ),
      );

      const response = await supertest(app)
        .post("/v1/configurations")
        .send({
          key: "general.motd",
          value: "Hello",
          type: "string",
          category: "general",
          targetServices: ["variamos_ms_notifications"],
        });

      expect(response.status).toBe(HttpStatusCodes.CONFLICT);
      expect(response.body.message).toContain("already exists");
    });

    it("answers 400 for a type the screen does not know", async () => {
      const create = vi.spyOn(mockUseCase, "createConfiguration");

      const response = await supertest(app)
        .post("/v1/configurations")
        .send({ key: "general.motd", value: "Hello", type: "date" });

      expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
      expect(create).not.toHaveBeenCalled();
    });

    it("answers 500 when the use case throws", async () => {
      vi.spyOn(logger, "err").mockImplementation(() => logger);
      vi.spyOn(mockUseCase, "createConfiguration").mockRejectedValue(
        new Error("boom"),
      );

      const response = await supertest(app)
        .post("/v1/configurations")
        .send({ key: "general.motd", value: "Hello" });

      expect(response.status).toBe(HttpStatusCodes.INTERNAL_SERVER_ERROR);
    });
  });

  describe("GET /v1/configurations error handling", () => {
    it("should return 500 INTERNAL_SERVER_ERROR when UseCase throws exception on query", async () => {
      const loggerSpy = vi.spyOn(logger, "err").mockImplementation(() => {});
      vi.spyOn(mockUseCase, "queryConfigurations").mockRejectedValue(
        new Error("Unexpected error"),
      );

      const response = await supertest(app).get("/v1/configurations");

      expect(response.status).toBe(HttpStatusCodes.INTERNAL_SERVER_ERROR);
      expect(response.body.errorCode).toBe(DomainErrorCodes.SYSTEM_ERROR);
      expect(loggerSpy).toHaveBeenCalledWith(
        expect.stringContaining("Error: Unexpected error"),
      );
    });
  });
});

// EV-144 lot 2 (AUTH-22): configurations::update alone let any account
// change the lockout, password and alert settings
describe("ConfigurationRouter security settings (EV-144 lot 2)", () => {
  const useCase = mock<ConfigurationUseCase>();
  const refused = new ResponseModel<void>("authorizeAccess").withError(
    DomainErrorCodes.FORBIDDEN,
    "Only accounts that can create permissions can change a security setting.",
  );
  const guard = { authorize: vi.fn(async () => refused) } satisfies AccessGuard;
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = { id: "operator-1" } as never;
    next();
  });
  app.use(
    "/v1/configurations",
    createConfigurationRouter(useCase, () => false, guard),
  );

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("asks the hierarchy for the key and stops at its refusal", async () => {
    const response = await supertest(app)
      .put("/v1/configurations/security.lockout.max_attempts")
      .send({ value: 100 });

    expect(response.status).toBe(HttpStatusCodes.FORBIDDEN);
    expect(guard.authorize).toHaveBeenCalledExactlyOnceWith("operator-1", {
      kind: "change-setting",
      key: "security.lockout.max_attempts",
    });
    expect(useCase.updateConfiguration).not.toHaveBeenCalled();
  });

  it("asks the hierarchy for the key a creation names", async () => {
    const response = await supertest(app)
      .post("/v1/configurations")
      .send({ key: "security.extra", value: 1, type: "number" });

    expect(response.status).toBe(HttpStatusCodes.FORBIDDEN);
    expect(guard.authorize).toHaveBeenCalledExactlyOnceWith("operator-1", {
      kind: "change-setting",
      key: "security.extra",
    });
    expect(useCase.createConfiguration).not.toHaveBeenCalled();
  });
});
