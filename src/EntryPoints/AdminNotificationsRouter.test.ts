import express from "express";
import { Op } from "sequelize";
import supertest from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import HttpStatusCodes from "#src/common/HttpStatusCodes.js";
import { NotificationRecipientDirectory } from "#src/DataProviders/Notification/NotificationRecipientDirectory.js";
import { RoleModel } from "#src/DataProviders/Role/Role.js";
import { UserModel } from "#src/DataProviders/User/User.js";
import { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import type { INotificationDispatcher } from "#src/Domain/Notification/INotificationDispatcher.js";
import { NotificationRefusedError } from "#src/Domain/Notification/INotificationDispatcher.js";
import { NotificationDispatchUseCase } from "#src/Domain/Notification/UseCase/NotificationDispatchUseCase.js";
import { createAdminNotificationsRouter } from "./AdminNotificationsRouter.js";
import { RATE_LIMITS } from "./RateLimits.js";

const activityJournal = { record: vi.fn().mockResolvedValue(undefined) };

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

// Mock Sequelize Models
vi.mock("#src/DataProviders/User/User.js", () => ({
  UserModel: {
    findAll: vi.fn(),
    findAndCountAll: vi.fn(),
  },
}));

// The associations of the real models: the models above are simulated
vi.mock("#src/DataProviders/User/UserRole.js", () => ({}));

vi.mock("#src/DataProviders/Role/Role.js", () => ({
  RoleModel: {
    findAll: vi.fn(),
    findAndCountAll: vi.fn(),
  },
}));

// Stands for the client of the notification service
const NotificationClientInstance = {
  dispatchNotification:
    vi.fn<INotificationDispatcher["dispatchNotification"]>(),
};

describe("AdminNotificationsRouter Integration Tests", () => {
  let app: express.Application;

  // A new router for each test, so that each starts below the limits
  beforeEach(() => {
    vi.clearAllMocks();
    // clearAllMocks keeps what a test made the models and the client answer:
    // each test sets its own (EV-94)
    vi.mocked(UserModel.findAll).mockReset();
    vi.mocked(UserModel.findAndCountAll).mockReset();
    vi.mocked(RoleModel.findAll).mockReset();
    vi.mocked(RoleModel.findAndCountAll).mockReset();
    vi.mocked(NotificationClientInstance.dispatchNotification).mockReset();
    app = express();
    app.use(express.json());
    // Simulate req.user for express; x-test-user signs in another account
    app.use((req, _res, next) => {
      const id = req.headers["x-test-user"];
      req.user = {
        id: typeof id === "string" ? id : "admin-user-id",
        name: "Admin",
        user: "admin",
        email: "admin@example.com",
      };
      next();
    });
    app.use(
      "/v1/admin/notifications",
      // The real use case and adapters, over the mocked models and client
      createAdminNotificationsRouter(
        new NotificationDispatchUseCase(
          new NotificationRecipientDirectory(),
          NotificationClientInstance,
          activityJournal,
        ),
      ),
    );
  });

  describe("POST /v1/admin/notifications/dispatch", () => {
    it("should return 400 if title or body is missing", async () => {
      const response = await supertest(app)
        .post("/v1/admin/notifications/dispatch")
        .send({
          audience: "broadcast",
          body: "Hello",
        });

      expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
      expect(response.body).toMatchObject({ errorCode: "INVALID_INPUT" });
      expect(response.body.message).toBe("Title and body are required.");
    });

    it("should return 400 for role audience if roles array is empty", async () => {
      const response = await supertest(app)
        .post("/v1/admin/notifications/dispatch")
        .send({
          audience: "role",
          title: "System Alert",
          body: "Roles body",
          roles: [],
        });

      expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
      expect(response.body).toMatchObject({ errorCode: "INVALID_INPUT" });
      expect(response.body.message).toBe(
        "At least one role is required for role audience.",
      );
    });

    it("should return 400 for users audience if userIds array is empty", async () => {
      const response = await supertest(app)
        .post("/v1/admin/notifications/dispatch")
        .send({
          audience: "users",
          title: "Alert",
          body: "Users body",
          userIds: [],
        });

      expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
      expect(response.body).toMatchObject({ errorCode: "INVALID_INPUT" });
      expect(response.body.message).toBe(
        "At least one user ID is required for users audience.",
      );
    });

    it("should dispatch to all users when audience is broadcast", async () => {
      const mockUsers: Partial<UserModel>[] = [
        { id: "user-1" },
        { id: "user-2" },
      ];
      vi.mocked(UserModel.findAll).mockResolvedValue(mockUsers as UserModel[]);
      vi.mocked(
        NotificationClientInstance.dispatchNotification,
      ).mockResolvedValue(undefined);

      const response = await supertest(app)
        .post("/v1/admin/notifications/dispatch")
        .send({
          audience: "broadcast",
          title: "Broadcast Title",
          body: "Broadcast Body",
        });

      expect(response.status).toBe(HttpStatusCodes.OK);
      expect(response.body.message).toBe(
        "Notification dispatched successfully.",
      );
      expect(UserModel.findAll).toHaveBeenCalledWith({
        attributes: ["id"],
        where: { isDeleted: false, isEnabled: true },
      });
      expect(
        NotificationClientInstance.dispatchNotification,
      ).toHaveBeenCalledWith({
        recipients: {
          userIds: ["user-1", "user-2"],
        },
        templateKey: "admin_alert",
        variables: {
          title: "Broadcast Title",
          body: "Broadcast Body",
        },
        actorId: "admin-user-id",
      });
    });

    it("should resolve roles to user IDs and dispatch when audience is role", async () => {
      const mockRolesWithUsers: (Omit<Partial<RoleModel>, "users"> & {
        users: Partial<UserModel>[];
      })[] = [
        {
          id: 1,
          name: "reviewer",
          users: [{ id: "user-1" }, { id: "user-3" }],
        },
      ];
      vi.mocked(RoleModel.findAll).mockResolvedValue(
        mockRolesWithUsers as RoleModel[],
      );
      vi.mocked(
        NotificationClientInstance.dispatchNotification,
      ).mockResolvedValue(undefined);

      const response = await supertest(app)
        .post("/v1/admin/notifications/dispatch")
        .send({
          audience: "role",
          title: "Role Title",
          body: "Role Body",
          roles: ["reviewer"],
        });

      expect(response.status).toBe(HttpStatusCodes.OK);
      expect(RoleModel.findAll).toHaveBeenCalledWith(
        expect.objectContaining({ where: { name: ["reviewer"] } }),
      );
      expect(
        NotificationClientInstance.dispatchNotification,
      ).toHaveBeenCalledWith({
        recipients: {
          userIds: ["user-1", "user-3"],
        },
        templateKey: "admin_alert",
        variables: {
          title: "Role Title",
          body: "Role Body",
        },
        actorId: "admin-user-id",
      });
    });

    it("should dispatch to specified userIds when audience is users", async () => {
      vi.mocked(UserModel.findAll).mockResolvedValue([
        { id: "user-1" },
      ] as UserModel[]);
      vi.mocked(
        NotificationClientInstance.dispatchNotification,
      ).mockResolvedValue(undefined);

      const response = await supertest(app)
        .post("/v1/admin/notifications/dispatch")
        .send({
          audience: "users",
          title: "User Title",
          body: "User Body",
          userIds: ["user-1"],
        });

      expect(response.status).toBe(HttpStatusCodes.OK);
      expect(
        NotificationClientInstance.dispatchNotification,
      ).toHaveBeenCalledWith({
        recipients: {
          userIds: ["user-1"],
        },
        templateKey: "admin_alert",
        variables: {
          title: "User Title",
          body: "User Body",
        },
        actorId: "admin-user-id",
      });
      expect(response.body.errorCode).toBeUndefined();
    });

    it("sends only to the active accounts of the list (NOT-04)", async () => {
      vi.mocked(UserModel.findAll).mockResolvedValue([
        { id: "user-1" },
      ] as UserModel[]);
      vi.mocked(
        NotificationClientInstance.dispatchNotification,
      ).mockResolvedValue(undefined);

      await supertest(app)
        .post("/v1/admin/notifications/dispatch")
        .send({
          audience: "users",
          title: "T",
          body: "B",
          userIds: ["user-1", "user-gone", "user-1"],
        });

      expect(UserModel.findAll).toHaveBeenCalledWith({
        attributes: ["id"],
        where: {
          id: ["user-1", "user-gone"],
          isDeleted: false,
          isEnabled: true,
        },
      });
      expect(
        vi.mocked(NotificationClientInstance.dispatchNotification).mock
          .calls[0]?.[0].recipients,
      ).toEqual({ userIds: ["user-1"] });
    });

    it("answers 400 to an audience without any active account, and sends nothing", async () => {
      vi.mocked(UserModel.findAll).mockResolvedValue([]);

      const response = await supertest(app)
        .post("/v1/admin/notifications/dispatch")
        .send({ audience: "broadcast", title: "T", body: "B" });

      expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
      expect(response.body.message).toBe("No active account in this audience.");
      expect(
        NotificationClientInstance.dispatchNotification,
      ).not.toHaveBeenCalled();
    });

    it("sends a large audience in batches under the same key (NOT-04)", async () => {
      const ids = Array.from({ length: 1_201 }, (_, i) => `user-${i}`);
      vi.mocked(UserModel.findAll).mockResolvedValue(
        ids.map((id) => ({ id })) as UserModel[],
      );
      vi.mocked(
        NotificationClientInstance.dispatchNotification,
      ).mockResolvedValue(undefined);

      const response = await supertest(app)
        .post("/v1/admin/notifications/dispatch")
        .send({
          audience: "broadcast",
          title: "T",
          body: "B",
          eventId: "5f0c2d4e-8a1b-4c3d-9e2f-1a2b3c4d5e6f",
        });

      expect(response.status).toBe(HttpStatusCodes.OK);
      const calls = vi.mocked(NotificationClientInstance.dispatchNotification)
        .mock.calls;
      expect(calls.map(([p]) => p.recipients.userIds?.length)).toEqual([
        500, 500, 201,
      ]);
      expect(calls.flatMap(([p]) => p.recipients.userIds)).toEqual(ids);
      expect(new Set(calls.map(([p]) => p.eventId))).toEqual(
        new Set(["admin-dispatch:5f0c2d4e-8a1b-4c3d-9e2f-1a2b3c4d5e6f"]),
      );
    });

    it("answers 400 when the notification service refuses the message", async () => {
      vi.mocked(UserModel.findAll).mockResolvedValue([
        { id: "user-1" },
      ] as UserModel[]);
      vi.mocked(
        NotificationClientInstance.dispatchNotification,
      ).mockRejectedValue(new NotificationRefusedError("refused"));

      const response = await supertest(app)
        .post("/v1/admin/notifications/dispatch")
        .send({ audience: "broadcast", title: "T", body: "B" });

      expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
      expect(response.body.message).toBe(
        "The notification service refused this message.",
      );
    });

    it.each([
      ["a body over 10,000 characters", { body: "x".repeat(10_001) }],
      ["an empty account id", { audience: "users", userIds: [" "] }],
      [
        "an account id over 100 characters",
        { audience: "users", userIds: ["u".repeat(101)] },
      ],
    ])("answers 400 to %s, as the service would", async (_name, extra) => {
      const response = await supertest(app)
        .post("/v1/admin/notifications/dispatch")
        .send({ audience: "broadcast", title: "T", body: "B", ...extra });

      expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
      expect(
        NotificationClientInstance.dispatchNotification,
      ).not.toHaveBeenCalled();
    });

    it("passes the key of the message, prefixed, to the notification service (EV-99)", async () => {
      // user-1 is an active account
      vi.mocked(UserModel.findAll).mockResolvedValue([
        { id: "user-1" },
      ] as UserModel[]);
      vi.mocked(
        NotificationClientInstance.dispatchNotification,
      ).mockResolvedValue(undefined);

      const response = await supertest(app)
        .post("/v1/admin/notifications/dispatch")
        .send({
          audience: "users",
          title: "User Title",
          body: "User Body",
          userIds: ["user-1"],
          eventId: "5f0c2d4e-8a1b-4c3d-9e2f-1a2b3c4d5e6f",
        });

      expect(response.status).toBe(HttpStatusCodes.OK);
      expect(
        vi.mocked(NotificationClientInstance.dispatchNotification).mock
          .calls[0]?.[0].eventId,
      ).toBe("admin-dispatch:5f0c2d4e-8a1b-4c3d-9e2f-1a2b3c4d5e6f");
    });

    it("sends no key when the interface gives none", async () => {
      // user-1 is an active account
      vi.mocked(UserModel.findAll).mockResolvedValue([
        { id: "user-1" },
      ] as UserModel[]);
      vi.mocked(
        NotificationClientInstance.dispatchNotification,
      ).mockResolvedValue(undefined);

      await supertest(app)
        .post("/v1/admin/notifications/dispatch")
        .send({
          audience: "users",
          title: "User Title",
          body: "User Body",
          userIds: ["user-1"],
        });

      expect(
        vi.mocked(NotificationClientInstance.dispatchNotification).mock
          .calls[0]?.[0],
      ).not.toHaveProperty("eventId");
    });

    it("journals the dispatch without the body of the message (T-24)", async () => {
      vi.mocked(UserModel.findAll).mockResolvedValue([
        { id: "user-1" },
        { id: "user-2" },
      ] as UserModel[]);
      vi.mocked(
        NotificationClientInstance.dispatchNotification,
      ).mockResolvedValue(undefined);
      activityJournal.record.mockClear();

      await supertest(app)
        .post("/v1/admin/notifications/dispatch")
        .send({
          audience: "users",
          title: "User Title",
          body: "User Body",
          userIds: ["user-1", "user-2"],
        })
        .expect(HttpStatusCodes.OK);

      expect(activityJournal.record).toHaveBeenCalledTimes(1);
      expect(activityJournal.record).toHaveBeenCalledWith(
        expect.objectContaining({
          actorId: "admin-user-id",
          action: "notification.dispatch",
          outcome: "success",
          after: {
            audience: "users",
            roles: null,
            title: "User Title",
            recipientCount: 2,
            announces: null,
          },
        }),
      );
      expect(JSON.stringify(activityJournal.record.mock.calls)).not.toContain(
        "User Body",
      );
    });

    it("records the setting a message announces (EV-115 lot A)", async () => {
      // user-1 is an active account
      vi.mocked(UserModel.findAll).mockResolvedValue([
        { id: "user-1" },
      ] as UserModel[]);
      vi.mocked(
        NotificationClientInstance.dispatchNotification,
      ).mockResolvedValue(undefined);
      activityJournal.record.mockClear();

      await supertest(app)
        .post("/v1/admin/notifications/dispatch")
        .send({
          audience: "users",
          title: "Password rules updated",
          body: "Passwords must now have at least 14 characters.",
          userIds: ["user-1"],
          announces: [
            "security.password.min_length",
            "security.password.require_special",
          ],
        })
        .expect(HttpStatusCodes.OK);

      expect(activityJournal.record).toHaveBeenCalledWith(
        expect.objectContaining({
          action: "notification.dispatch",
          outcome: "success",
          after: expect.objectContaining({
            announces: [
              "security.password.min_length",
              "security.password.require_special",
            ],
          }),
        }),
      );
    });

    it("refuses to announce a setting users are not told about, and sends nothing", async () => {
      vi.mocked(NotificationClientInstance.dispatchNotification).mockClear();

      const response = await supertest(app)
        .post("/v1/admin/notifications/dispatch")
        .send({
          audience: "users",
          title: "T",
          body: "B",
          userIds: ["user-1"],
          announces: [
            "security.password.min_length",
            "security.cookie.max_age",
          ],
        })
        .expect(HttpStatusCodes.BAD_REQUEST);

      expect(response.body.message).toBe(
        "This setting is not one that users are told about.",
      );
      expect(
        NotificationClientInstance.dispatchNotification,
      ).not.toHaveBeenCalled();
    });

    it("journals a refused dispatch as failed", async () => {
      activityJournal.record.mockClear();

      await supertest(app)
        .post("/v1/admin/notifications/dispatch")
        .send({ audience: "users", title: "T", body: "B", userIds: [] })
        .expect(HttpStatusCodes.BAD_REQUEST);

      expect(activityJournal.record).toHaveBeenCalledWith(
        expect.objectContaining({
          action: "notification.dispatch",
          outcome: "failed",
          errorCode: "INVALID_INPUT",
        }),
      );
    });

    it("answers a generic message when the dispatch fails", async () => {
      // user-1 is an active account
      vi.mocked(UserModel.findAll).mockResolvedValue([
        { id: "user-1" },
      ] as UserModel[]);
      vi.mocked(
        NotificationClientInstance.dispatchNotification,
      ).mockRejectedValue(new Error("connect ECONNREFUSED 10.0.0.5:3001"));

      const response = await supertest(app)
        .post("/v1/admin/notifications/dispatch")
        .send({
          audience: "users",
          title: "User Title",
          body: "User Body",
          userIds: ["user-1"],
        });

      expect(response.status).toBe(HttpStatusCodes.INTERNAL_SERVER_ERROR);
      expect(response.body).toMatchObject({
        errorCode: "SYSTEM_ERROR",
        message: "An unexpected error occurred. Please try again later.",
      });
      expect(JSON.stringify(response.body)).not.toContain("ECONNREFUSED");
    });
  });

  describe("POST /v1/admin/notifications/recipients/count (UX-02)", () => {
    const count = (body: object) =>
      supertest(app)
        .post("/v1/admin/notifications/recipients/count")
        .send(body);

    it("counts the accounts of a broadcast, sends nothing and records nothing", async () => {
      vi.mocked(UserModel.findAll).mockResolvedValue([
        { id: "user-1" },
        { id: "user-2" },
        { id: "user-3" },
      ] as UserModel[]);

      const response = await count({ audience: "broadcast" });

      expect(response.status).toBe(HttpStatusCodes.OK);
      expect(response.body.data).toEqual({ count: 3 });
      expect(UserModel.findAll).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { isDeleted: false, isEnabled: true },
        }),
      );
      expect(
        NotificationClientInstance.dispatchNotification,
      ).not.toHaveBeenCalled();
      expect(activityJournal.record).not.toHaveBeenCalled();
    });

    it("counts an account holding two of the roles once", async () => {
      vi.mocked(RoleModel.findAll).mockResolvedValue([
        { name: "admin", users: [{ id: "user-1" }, { id: "user-2" }] },
        { name: "editor", users: [{ id: "user-2" }] },
      ] as never);

      const response = await count({
        audience: "role",
        roles: ["admin", "editor"],
      });

      expect(response.body.data).toEqual({ count: 2 });
    });

    it("answers 400 for an audience without recipients", async () => {
      const response = await count({ audience: "users", userIds: [] });

      expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
      expect(response.body).toMatchObject({
        transactionId: "countNotificationRecipients",
        errorCode: "INVALID_INPUT",
      });
    });

    it("answers a generic message when the database fails", async () => {
      vi.mocked(UserModel.findAll).mockRejectedValue(new Error("db down"));

      const response = await count({ audience: "broadcast" });

      expect(response.status).toBe(HttpStatusCodes.INTERNAL_SERVER_ERROR);
      expect(JSON.stringify(response.body)).not.toContain("db down");
    });

    it("refuses the counts of an account past its limit (ADM-N38)", async () => {
      const { limit } = RATE_LIMITS.recipientCountPerAccount;
      // An audience without recipients: refused, but counted all the same
      for (let i = 0; i < limit; i++) {
        expect((await count({ audience: "users", userIds: [] })).status).toBe(
          HttpStatusCodes.BAD_REQUEST,
        );
      }

      const refused = await count({ audience: "broadcast" });

      expect(refused.status).toBe(HttpStatusCodes.TOO_MANY_REQUESTS);
      expect(refused.body).toMatchObject({
        transactionId: "countNotificationRecipients",
        errorCode: "TOO_MANY_REQUESTS",
      });
      expect(UserModel.findAll).not.toHaveBeenCalled();
    });
  });

  // The choice of the recipients under the permission to send (FEA-11)
  describe("GET /v1/admin/notifications/recipients/users (FEA-11)", () => {
    const found = (rows: object[], count = rows.length) =>
      vi
        .mocked(UserModel.findAndCountAll)
        .mockResolvedValue({ rows, count } as never);
    const queryOf = () =>
      vi.mocked(UserModel.findAndCountAll).mock.calls[0]?.[0] as {
        attributes: string[];
        where: Record<string | symbol, unknown>;
        limit: number;
        offset: number;
      };

    it("gives the active accounts, their address masked", async () => {
      found(
        [
          {
            id: "u-1",
            name: "Ana",
            user: "ana",
            email: "ana.lopez@example.org",
          },
          { id: "u-2", name: "Bo", user: "bo", email: "bo@example.org" },
        ],
        42,
      );

      const response = await supertest(app)
        .get("/v1/admin/notifications/recipients/users")
        .query({ search: " an ", pageNumber: "2" });

      expect(response.status).toBe(HttpStatusCodes.OK);
      expect(response.body).toEqual({
        transactionId: "searchNotificationRecipientUsers",
        totalCount: 42,
        data: [
          { id: "u-1", name: "Ana", user: "ana", email: "an•••@example.org" },
          { id: "u-2", name: "Bo", user: "bo", email: "b•••@example.org" },
        ],
      });
      const query = queryOf();
      expect(query.attributes).toEqual(["id", "name", "user", "email"]);
      expect(query.where).toMatchObject({ isDeleted: false, isEnabled: true });
      expect(query.where[Op.or]).toEqual([
        { name: { [Op.iLike]: "%an%" } },
        { user: { [Op.iLike]: "%an%" } },
      ]);
      expect(query).toMatchObject({ limit: 20, offset: 20 });
    });

    it("searches the name and the user name, never the address", async () => {
      found([]);

      await supertest(app)
        .get("/v1/admin/notifications/recipients/users")
        .query({ search: "ana@example.org" });

      expect(queryOf().where[Op.or]).toEqual([
        { name: { [Op.iLike]: "%ana@example.org%" } },
        { user: { [Op.iLike]: "%ana@example.org%" } },
      ]);
    });

    it("lists every active account without a search", async () => {
      found([]);

      await supertest(app).get("/v1/admin/notifications/recipients/users");

      expect(Object.getOwnPropertySymbols(queryOf().where)).toEqual([]);
    });

    it.each([
      [{ pageSize: "101" }, "pageNumber and pageSize"],
      [{ pageNumber: "0" }, "pageNumber and pageSize"],
      [{ search: "x".repeat(101) }, "search is at most 100 characters."],
    ])("refuses the query %j", async (query, message) => {
      const response = await supertest(app)
        .get("/v1/admin/notifications/recipients/users")
        .query(query);

      expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
      expect(response.body.message).toContain(message);
      expect(UserModel.findAndCountAll).not.toHaveBeenCalled();
    });

    it("answers 500 when the accounts cannot be read", async () => {
      vi.mocked(UserModel.findAndCountAll).mockRejectedValue(
        new Error("db down"),
      );

      const response = await supertest(app).get(
        "/v1/admin/notifications/recipients/users",
      );

      expect(response.status).toBe(HttpStatusCodes.INTERNAL_SERVER_ERROR);
    });
  });

  describe("GET /v1/admin/notifications/recipients/roles (FEA-11)", () => {
    it("gives the id and the name of the roles", async () => {
      vi.mocked(RoleModel.findAndCountAll).mockResolvedValue({
        rows: [
          { id: 1, name: "Admin" },
          { id: 4, name: "Teacher" },
        ],
        count: 2,
      } as never);

      const response = await supertest(app).get(
        "/v1/admin/notifications/recipients/roles",
      );

      expect(response.status).toBe(HttpStatusCodes.OK);
      expect(response.body).toEqual({
        transactionId: "queryNotificationRecipientRoles",
        totalCount: 2,
        data: [
          { id: 1, name: "Admin" },
          { id: 4, name: "Teacher" },
        ],
      });
      expect(RoleModel.findAndCountAll).toHaveBeenCalledWith(
        expect.objectContaining({
          attributes: ["id", "name"],
          limit: 100,
          offset: 0,
        }),
      );
    });

    it("refuses a page that is not valid", async () => {
      const response = await supertest(app)
        .get("/v1/admin/notifications/recipients/roles")
        .query({ pageSize: "1000" });

      expect(response.status).toBe(HttpStatusCodes.BAD_REQUEST);
      expect(RoleModel.findAndCountAll).not.toHaveBeenCalled();
    });

    it("allows 600 searches an hour per account", () => {
      expect(RATE_LIMITS.recipientSearchPerAccount).toEqual({
        windowMs: 60 * 60 * 1000,
        limit: 600,
      });
    });
  });

  describe("limit of the dispatches (ADM-N38)", () => {
    const dispatch = (user: string) =>
      supertest(app)
        .post("/v1/admin/notifications/dispatch")
        .set("x-test-user", user)
        .send({ audience: "broadcast", title: "Maintenance", body: "Tonight" });

    it("allows 10 dispatches an hour per account", () => {
      expect(RATE_LIMITS.notificationDispatchPerAccount).toEqual({
        windowMs: 60 * 60 * 1000,
        limit: 10,
      });
    });

    it("refuses the dispatches of an account past its limit, not those of another", async () => {
      vi.mocked(UserModel.findAll).mockResolvedValue([
        { id: "user-1" },
      ] as UserModel[]);
      NotificationClientInstance.dispatchNotification.mockResolvedValue();
      const { limit } = RATE_LIMITS.notificationDispatchPerAccount;
      for (let i = 0; i < limit; i++) {
        expect((await dispatch("busy-admin")).status).toBe(HttpStatusCodes.OK);
      }

      const refused = await dispatch("busy-admin");
      const other = await dispatch("calm-admin");

      expect(refused.status).toBe(HttpStatusCodes.TOO_MANY_REQUESTS);
      expect(refused.headers["retry-after"]).toBeDefined();
      expect(other.status).toBe(HttpStatusCodes.OK);
      expect(
        NotificationClientInstance.dispatchNotification,
      ).toHaveBeenCalledTimes(limit + 1);
    });
  });

  describe("domain error HTTP status mapping", () => {
    it.each([
      [DomainErrorCodes.INVALID_INPUT, HttpStatusCodes.BAD_REQUEST],
      [DomainErrorCodes.FORBIDDEN, HttpStatusCodes.FORBIDDEN],
      [DomainErrorCodes.ENTITY_NOT_FOUND, HttpStatusCodes.NOT_FOUND],
      [DomainErrorCodes.SYSTEM_ERROR, HttpStatusCodes.INTERNAL_SERVER_ERROR],
      [DomainErrorCodes.UNAVAILABLE, HttpStatusCodes.SERVICE_UNAVAILABLE],
    ])(
      "maps %s to HTTP %d on /dispatch and /recipients/count",
      async (errorCode, expectedStatus) => {
        const useCase = {
          dispatch: vi
            .fn()
            .mockResolvedValue(
              new ResponseModel<void>("dispatchNotification").withError(
                errorCode,
                "Domain error",
              ),
            ),
          countRecipients: vi
            .fn()
            .mockResolvedValue(
              new ResponseModel<{ count: number }>(
                "countNotificationRecipients",
              ).withError(errorCode, "Domain error"),
            ),
          searchRecipientUsers: vi.fn(),
          recipientRoles: vi.fn(),
        } as unknown as NotificationDispatchUseCase;
        const mappedApp = express();
        mappedApp.use(express.json());
        mappedApp.use((req, _res, next) => {
          req.user = {
            id: "admin-user-id",
            name: "Admin",
            user: "admin",
            email: "admin@example.com",
          };
          next();
        });
        mappedApp.use(
          "/v1/admin/notifications",
          createAdminNotificationsRouter(useCase),
        );

        const dispatchRes = await supertest(mappedApp)
          .post("/v1/admin/notifications/dispatch")
          .send({
            audience: "broadcast",
            title: "Notice",
            body: "Body",
          });
        const countRes = await supertest(mappedApp)
          .post("/v1/admin/notifications/recipients/count")
          .send({ audience: "broadcast" });

        expect(dispatchRes.status).toBe(expectedStatus);
        expect(dispatchRes.body).toMatchObject({ errorCode });
        expect(countRes.status).toBe(expectedStatus);
        expect(countRes.body).toMatchObject({ errorCode });
      },
    );
  });
});
