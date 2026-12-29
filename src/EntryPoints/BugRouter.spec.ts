import { mock } from "vitest-mock-extended";

const mockValidateSession = vi.fn();

vi.mock("@variamosple/variamos-security", () => ({
  isAuthenticated: (
    req: express.Request,
    _res: express.Response,
    next: express.NextFunction,
  ) => {
    (req as { user?: { id: string; email?: string } }).user = {
      id: "admin-123",
      email: "admin@example.com",
    };
    next();
  },
  hasPermissions:
    () =>
    (
      _req: express.Request,
      _res: express.Response,
      next: express.NextFunction,
    ) =>
      next(),
  isLogged:
    () =>
    (
      _req: express.Request,
      _res: express.Response,
      next: express.NextFunction,
    ) =>
      next(),
  checkSession:
    () =>
    (
      _req: express.Request,
      _res: express.Response,
      next: express.NextFunction,
    ) =>
      next(),
  validateSession: (token: string) => mockValidateSession(token),
}));

import cookieParser from "cookie-parser";
import express, { type RequestHandler } from "express";
import multer from "multer";
import request from "supertest";
import logger from "#src/common/logger.js";
import { Bug } from "#src/Domain/Bug/Entity/Bug.js";
import { BugAttachment } from "#src/Domain/Bug/Entity/BugAttachment.js";
import { BugNote } from "#src/Domain/Bug/Entity/BugNote.js";
import type { BugStatusLog } from "#src/Domain/Bug/Entity/BugStatusLog.js";
import type { BugAssignmentUseCase } from "#src/Domain/Bug/UseCase/BugAssignmentUseCase.js";
import type { BugAttachmentUseCase } from "#src/Domain/Bug/UseCase/BugAttachmentUseCase.js";
import type { BugLifecycleUseCase } from "#src/Domain/Bug/UseCase/BugLifecycleUseCase.js";
import type { BugQueryUseCase } from "#src/Domain/Bug/UseCase/BugQueryUseCase.js";
import type { BugSubmissionUseCase } from "#src/Domain/Bug/UseCase/BugSubmissionUseCase.js";
import type { BugSyncUseCase } from "#src/Domain/Bug/UseCase/BugSyncUseCase.js";
import { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import { MAX_ATTACHMENT_SIZE_BYTES } from "#src/Domain/Core/File/AllowedFileType.js";
import { createBugRouter } from "./BugRouter.js";
import { INTERNAL_ERROR_MESSAGE } from "./errorResponse.js";

const mockLoggerInfo = vi.spyOn(logger, "info").mockImplementation(() => {});
const mockLoggerErr = vi.spyOn(logger, "err").mockImplementation(() => {});

// Everything written to the logs during a test, to check that no token or
// session content is logged.
const loggedText = () =>
  [...mockLoggerInfo.mock.calls, ...mockLoggerErr.mock.calls]
    .map((call) => call.map(String).join(" "))
    .join("\n");

const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00,
]);

const mockBugSubmissionUseCase = mock<BugSubmissionUseCase>();
const mockBugLifecycleUseCase = mock<BugLifecycleUseCase>();
const mockBugSyncUseCase = mock<BugSyncUseCase>();
const mockBugQueryUseCase = mock<BugQueryUseCase>();
const mockBugAttachmentUseCase = mock<BugAttachmentUseCase>();
const mockBugAssignmentUseCase = mock<BugAssignmentUseCase>();

// Use memory storage for testing to bypass physical disk writes and keep tests clean
const mockUpload = multer({ storage: multer.memoryStorage() });
const mockAuth: RequestHandler = (req, _res, next) => {
  (req as { user?: { id: string; email?: string } }).user = {
    id: "admin-123",
    email: "admin@example.com",
  };
  next();
};

const app = express();
app.use(express.json());
app.use((req, _res, next) => {
  (req as { user?: { id: string; email?: string } }).user = {
    id: "admin-123",
    email: "admin@example.com",
  };
  next();
});
app.use(
  "/bugs",
  createBugRouter({
    bugSubmissionUseCase: mockBugSubmissionUseCase,
    bugLifecycleUseCase: mockBugLifecycleUseCase,
    bugSyncUseCase: mockBugSyncUseCase,
    bugQueryUseCase: mockBugQueryUseCase,
    bugAttachmentUseCase: mockBugAttachmentUseCase,
    upload: mockUpload,
    authMiddleware: mockAuth,
    bugAssignmentUseCase: mockBugAssignmentUseCase,
  }),
);

describe("BugRouter HTTP Integration Tests", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("GET /", () => {
    it("should return 200 and bug list on success", async () => {
      const mockBugs = [
        Bug.builder()
          .setId("gh-1")
          .setTitle("GitHub Issue 1")
          .setStatus("open")
          .build(),
      ];
      mockBugQueryUseCase.queryBugs.mockResolvedValue(
        new ResponseModel<Bug[]>("tx-id").withResponse(mockBugs),
      );

      const res = await request(app)
        .get("/bugs")
        .query({ repo: "VariaMos/VariaMosAdmin", status: "open" });

      expect(res.status).toBe(200);
      expect(res.body.data).toHaveLength(1);
      expect(res.body.data[0].id).toBe("gh-1");
      expect(mockBugQueryUseCase.queryBugs).toHaveBeenCalledWith(
        expect.objectContaining({
          transactionId: "queryBugs",
        }),
      );
    });

    it("should map domain error codes to correct HTTP error codes", async () => {
      mockBugQueryUseCase.queryBugs.mockResolvedValue(
        new ResponseModel<Bug[]>("tx-id").withError(
          DomainErrorCodes.INVALID_INPUT,
          "Invalid repository format",
        ),
      );

      const res = await request(app)
        .get("/bugs")
        .query({ repo: "invalid-repo" });

      expect(res.status).toBe(400);
      expect(res.body.message).toBe("Invalid repository format");
    });

    it.each(["/bugs", "/bugs/local"])(
      "%s passes the component filter to the use case",
      async (path) => {
        mockBugQueryUseCase.queryBugs.mockResolvedValue(
          new ResponseModel<Bug[]>("tx-id").withResponse([]),
        );
        mockBugQueryUseCase.queryLocalBugs.mockResolvedValue(
          new ResponseModel<Bug[]>("tx-id").withResponse([]),
        );

        await request(app).get(path).query({ component: "model" });

        const [req] =
          (path === "/bugs"
            ? mockBugQueryUseCase.queryBugs.mock.calls
            : mockBugQueryUseCase.queryLocalBugs.mock.calls)[0] ?? [];
        expect(req?.data?.component).toBe("model");
      },
    );

    it("passes the assignee filter to the use case", async () => {
      mockBugQueryUseCase.queryBugs.mockResolvedValue(
        new ResponseModel<Bug[]>("tx-id").withResponse([]),
      );

      await request(app).get("/bugs").query({ assignee: "admin-7" });
      await request(app).get("/bugs");

      const filters = mockBugQueryUseCase.queryBugs.mock.calls.map(
        ([req]) => req.data?.assigneeId,
      );
      expect(filters).toEqual(["admin-7", undefined]);
    });

    it.each(["/bugs", "/bugs/local"])(
      "%s asks for the first page of 20 bugs by default, or the page given",
      async (path) => {
        const query =
          path === "/bugs"
            ? mockBugQueryUseCase.queryBugs
            : mockBugQueryUseCase.queryLocalBugs;
        query.mockResolvedValue(
          new ResponseModel<Bug[]>("tx-id").withResponse([], 45),
        );

        const res = await request(app).get(path);
        await request(app).get(path).query({ pageNumber: 3, pageSize: 100 });

        expect(res.body.totalCount).toBe(45);
        expect(
          query.mock.calls.map(([req]) => [
            req.data?.pageNumber,
            req.data?.pageSize,
          ]),
        ).toEqual([
          [1, 20],
          [3, 100],
        ]);
      },
    );

    it.each([
      ["/bugs", { pageNumber: 0 }],
      ["/bugs", { pageNumber: "two" }],
      ["/bugs/local", { pageSize: 101 }],
      ["/bugs/local", { pageSize: 1.5 }],
      ["/bugs/local", { pageSize: ["10", "20"] }],
    ])("%s answers 400 for the page %o", async (path, page) => {
      const res = await request(app).get(path).query(page);

      expect(res.status).toBe(400);
      expect(res.body.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
      expect(mockBugQueryUseCase.queryBugs).not.toHaveBeenCalled();
      expect(mockBugQueryUseCase.queryLocalBugs).not.toHaveBeenCalled();
    });
  });

  describe("GET /bugs/assignable-users", () => {
    it("answers the administrators a bug can be assigned to", async () => {
      mockBugAssignmentUseCase.queryAssignableUsers.mockResolvedValue(
        new ResponseModel<{ id: string; name: string }[]>("tx").withResponse([
          { id: "admin-7", name: "Ana" },
        ]),
      );

      const res = await request(app).get("/bugs/assignable-users");

      expect(res.status).toBe(200);
      expect(res.body.data).toEqual([{ id: "admin-7", name: "Ana" }]);
    });
  });

  describe("PUT /bugs/:id/assignees", () => {
    it("replaces the assignees, on behalf of the signed-in administrator", async () => {
      mockBugAssignmentUseCase.setAssignees.mockResolvedValue(
        new ResponseModel<{ id: string; name: string }[]>("tx").withResponse([
          { id: "admin-7", name: "Ana" },
        ]),
      );

      const res = await request(app)
        .put("/bugs/7a9e2c4b-1d3f-4a6b-8c5e-0f1a2b3c4d5e/assignees")
        .send({ userIds: ["admin-7"] });

      expect(res.status).toBe(200);
      expect(res.body.data).toEqual([{ id: "admin-7", name: "Ana" }]);
      expect(mockBugAssignmentUseCase.setAssignees).toHaveBeenCalledWith(
        expect.objectContaining({
          data: {
            bugId: "7a9e2c4b-1d3f-4a6b-8c5e-0f1a2b3c4d5e",
            userIds: ["admin-7"],
          },
          actorId: "admin-123",
        }),
      );
    });

    it.each([
      [{}, "userIds"],
      [{ userIds: "admin-7" }, "userIds"],
      [{ userIds: ["admin-7", 3] }, "userIds.1"],
      [{ userIds: [""] }, "userIds.0"],
      [{ userIds: Array.from({ length: 101 }, (_, i) => `a-${i}`) }, "userIds"],
    ])(
      "refuses %j without calling the use case (DOC-26)",
      async (body, field) => {
        const res = await request(app)
          .put("/bugs/7a9e2c4b-1d3f-4a6b-8c5e-0f1a2b3c4d5e/assignees")
          .send(body);

        expect(res.status).toBe(400);
        expect(res.body.message).toBe(`The field "${field}" is invalid.`);
        expect(mockBugAssignmentUseCase.setAssignees).not.toHaveBeenCalled();
      },
    );

    it("answers the error of the use case", async () => {
      mockBugAssignmentUseCase.setAssignees.mockResolvedValue(
        new ResponseModel<{ id: string; name: string }[]>("tx").withError(
          DomainErrorCodes.ENTITY_NOT_FOUND,
          "Bug not found.",
        ),
      );

      const res = await request(app)
        .put("/bugs/7a9e2c4b-1d3f-4a6b-8c5e-0f1a2b3c4d5e/assignees")
        .send({ userIds: [] });

      expect(res.status).toBe(404);
    });
  });

  describe("GET /bugs/local", () => {
    it("should fetch local inbox bugs successfully", async () => {
      const localBugs = [
        Bug.builder()
          .setId("4c1f8a2e-6b3d-4e5f-9a7c-1d2e3f4a5b6c")
          .setTitle("Local Bug 1")
          .setStatus("pending")
          .build(),
      ];
      mockBugQueryUseCase.queryLocalBugs.mockResolvedValue(
        new ResponseModel<Bug[]>("tx-id").withResponse(localBugs),
      );

      const res = await request(app)
        .get("/bugs/local")
        .query({ status: "pending" });

      expect(res.status).toBe(200);
      expect(res.body.data[0].id).toBe("4c1f8a2e-6b3d-4e5f-9a7c-1d2e3f4a5b6c");
      expect(mockBugQueryUseCase.queryLocalBugs).toHaveBeenCalledWith(
        expect.objectContaining({
          transactionId: "queryLocalBugs",
        }),
      );
    });
  });

  describe("POST /bugs/:id/reject", () => {
    it("should successfully reject a local bug", async () => {
      const rejectedBug = Bug.builder()
        .setId("4c1f8a2e-6b3d-4e5f-9a7c-1d2e3f4a5b6c")
        .setStatus("rejected")
        .build();
      mockBugLifecycleUseCase.rejectBug.mockResolvedValue(
        new ResponseModel<Bug>("tx-id").withResponse(rejectedBug),
      );

      const res = await request(app)
        .post("/bugs/4c1f8a2e-6b3d-4e5f-9a7c-1d2e3f4a5b6c/reject")
        .send();

      expect(res.status).toBe(200);
      expect(res.body.data.status).toBe("rejected");
      expect(mockBugLifecycleUseCase.rejectBug).toHaveBeenCalledWith(
        expect.objectContaining({
          transactionId: "rejectBug",
          data: {
            id: "4c1f8a2e-6b3d-4e5f-9a7c-1d2e3f4a5b6c",
            adminId: "admin-123",
          },
          actorId: "admin-123",
        }),
      );
    });

    it("should return 404 if bug is not found", async () => {
      mockBugLifecycleUseCase.rejectBug.mockResolvedValue(
        new ResponseModel<Bug>("tx-id").withError(
          DomainErrorCodes.ENTITY_NOT_FOUND,
          "Local bug not found.",
        ),
      );

      const res = await request(app)
        .post("/bugs/00000000-0000-4000-8000-000000000000/reject")
        .send();

      expect(res.status).toBe(404);
      expect(res.body.message).toBe("Local bug not found.");
    });
  });

  describe("POST /bugs/:id/restore", () => {
    it("should successfully restore a bug", async () => {
      const restoredBug = Bug.builder()
        .setId("4c1f8a2e-6b3d-4e5f-9a7c-1d2e3f4a5b6c")
        .setStatus("pending")
        .build();
      mockBugLifecycleUseCase.restoreBug.mockResolvedValue(
        new ResponseModel<Bug>("tx-id").withResponse(restoredBug),
      );

      const res = await request(app)
        .post("/bugs/4c1f8a2e-6b3d-4e5f-9a7c-1d2e3f4a5b6c/restore")
        .send();

      expect(res.status).toBe(200);
      expect(res.body.data.status).toBe("pending");
      expect(mockBugLifecycleUseCase.restoreBug).toHaveBeenCalledWith(
        expect.objectContaining({
          transactionId: "restoreBug",
          data: {
            id: "4c1f8a2e-6b3d-4e5f-9a7c-1d2e3f4a5b6c",
            adminId: "admin-123",
          },
          actorId: "admin-123",
        }),
      );
    });
  });

  describe("GET /bugs/repos", () => {
    it("should successfully query managed repos", async () => {
      mockBugQueryUseCase.queryBugRepos.mockResolvedValue(
        new ResponseModel<string[]>("tx-id").withResponse([
          "VariaMos/VariaMosAdmin",
        ]),
      );

      const res = await request(app).get("/bugs/repos");

      expect(res.status).toBe(200);
      expect(res.body.data).toEqual(["VariaMos/VariaMosAdmin"]);
      expect(mockBugQueryUseCase.queryBugRepos).toHaveBeenCalledWith(
        expect.objectContaining({
          transactionId: "queryBugRepos",
        }),
      );
    });

    it("should return 500 when queryBugRepos throws an exception", async () => {
      mockBugQueryUseCase.queryBugRepos.mockRejectedValue(
        new Error("Internal Config Fail"),
      );

      const res = await request(app).get("/bugs/repos");

      expect(res.status).toBe(500);
      expect(res.body).toMatchObject({
        errorCode: DomainErrorCodes.SYSTEM_ERROR,
        message: INTERNAL_ERROR_MESSAGE,
      });
      expect(JSON.stringify(res.body)).not.toContain("Internal Config Fail");
    });
  });

  describe("GET /bugs/categories", () => {
    it("should successfully query allowed categories", async () => {
      mockBugQueryUseCase.queryCategories.mockResolvedValue(
        new ResponseModel<string[]>("tx-id").withResponse(["Editor", "Model"]),
      );

      const res = await request(app).get("/bugs/categories");

      expect(res.status).toBe(200);
      expect(res.body.data).toEqual(["Editor", "Model"]);
      expect(mockBugQueryUseCase.queryCategories).toHaveBeenCalledWith(
        expect.objectContaining({
          transactionId: "queryCategories",
        }),
      );
    });

    it("should return 500 when queryCategories throws an exception", async () => {
      mockBugQueryUseCase.queryCategories.mockRejectedValue(
        new Error("Database Query Failed"),
      );

      const res = await request(app).get("/bugs/categories");

      expect(res.status).toBe(500);
      expect(res.body).toMatchObject({
        errorCode: DomainErrorCodes.SYSTEM_ERROR,
        message: INTERNAL_ERROR_MESSAGE,
      });
      expect(JSON.stringify(res.body)).not.toContain("Database Query Failed");
    });
  });

  describe("POST /bugs", () => {
    it("should successfully create a new local bug without attachment", async () => {
      const newBug = Bug.builder()
        .setId("local-new")
        .setTitle("UI Crash")
        .build();
      mockBugSubmissionUseCase.createBug.mockResolvedValue(
        new ResponseModel<Bug>("tx-id").withResponse(newBug),
      );

      const res = await request(app).post("/bugs").send({
        title: "UI Crash",
        description: "Crashes on click",
        category: "Editor",
        priority: "medium",
        reporterEmail: "user@example.com",
        githubRepo: "VariaMos/VariaMosAdmin",
      });

      expect(res.status).toBe(201); // created success code mapped to HttpStatusCodes.CREATED
      expect(res.body.data.id).toBe("local-new");
      expect(mockBugSubmissionUseCase.createBug).toHaveBeenCalledWith(
        expect.objectContaining({
          transactionId: "createBug",
          data: expect.objectContaining({
            createdById: "admin-123",
            reporterEmail: "user@example.com",
            githubRepo: "VariaMos/VariaMosAdmin",
          }),
        }),
      );
    });

    it("passes a critical severity and the component to the use case", async () => {
      mockBugSubmissionUseCase.createBug.mockResolvedValue(
        new ResponseModel<Bug>("tx-id").withResponse(
          Bug.builder().setId("b1").build(),
        ),
      );

      await request(app).post("/bugs").send({
        title: "UI Crash",
        description: "Crashes on click",
        category: "Editor",
        priority: "critical",
        component: "language",
      });

      expect(mockBugSubmissionUseCase.createBug).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            priority: "critical",
            component: "language",
          }),
        }),
      );
    });

    it("should pass the file content and declared name to the use case", async () => {
      const newBug = Bug.builder().setId("local-file").build();
      mockBugSubmissionUseCase.createBug.mockResolvedValue(
        new ResponseModel<Bug>("tx-id").withResponse(newBug),
      );

      const res = await request(app)
        .post("/bugs")
        .attach("file", PNG_BYTES, "screenshot.png")
        .field("title", "Bug with image")
        .field("description", "Desc")
        .field("category", "Editor");

      expect(res.status).toBe(201);
      const passedFile =
        mockBugSubmissionUseCase.createBug.mock.calls[0]?.[0].data?.file;
      expect(passedFile?.originalName).toBe("screenshot.png");
      expect(Buffer.from(passedFile?.content ?? [])).toEqual(PNG_BYTES);
    });

    it("should return 500 when creation throws an error", async () => {
      mockBugSubmissionUseCase.createBug.mockRejectedValue(
        new Error("Required fields missing"),
      );

      const res = await request(app).post("/bugs").send({});

      expect(res.status).toBe(500);
      expect(res.body).toMatchObject({
        errorCode: DomainErrorCodes.SYSTEM_ERROR,
        message: INTERNAL_ERROR_MESSAGE,
      });
      expect(JSON.stringify(res.body)).not.toContain("Required fields missing");
    });
  });

  describe("GET /bugs/:id/history", () => {
    it("should successfully fetch bug status log history", async () => {
      mockBugQueryUseCase.queryHistory.mockResolvedValue(
        new ResponseModel<BugStatusLog[]>("tx-id").withResponse([]),
      );

      const res = await request(app).get(
        "/bugs/4c1f8a2e-6b3d-4e5f-9a7c-1d2e3f4a5b6c/history",
      );

      expect(res.status).toBe(200);
      expect(mockBugQueryUseCase.queryHistory).toHaveBeenCalledWith(
        expect.objectContaining({
          transactionId: "queryHistory",
          data: "4c1f8a2e-6b3d-4e5f-9a7c-1d2e3f4a5b6c",
        }),
      );
    });

    it("should return 500 when fetching history throws", async () => {
      mockBugQueryUseCase.queryHistory.mockRejectedValue(
        new Error("DB Query Timeout"),
      );

      const res = await request(app).get(
        "/bugs/4c1f8a2e-6b3d-4e5f-9a7c-1d2e3f4a5b6c/history",
      );

      expect(res.status).toBe(500);
      expect(res.body).toMatchObject({
        errorCode: DomainErrorCodes.SYSTEM_ERROR,
        message: INTERNAL_ERROR_MESSAGE,
      });
      expect(JSON.stringify(res.body)).not.toContain("DB Query Timeout");
    });
  });

  describe("POST /bugs/:id/status", () => {
    it("should successfully update bug status", async () => {
      const updatedBug = Bug.builder()
        .setId("4c1f8a2e-6b3d-4e5f-9a7c-1d2e3f4a5b6c")
        .setStatus("closed")
        .build();
      mockBugLifecycleUseCase.updateStatus.mockResolvedValue(
        new ResponseModel<Bug>("tx-id").withResponse(updatedBug),
      );

      const res = await request(app)
        .post("/bugs/4c1f8a2e-6b3d-4e5f-9a7c-1d2e3f4a5b6c/status")
        .send({
          status: "closed",
          comment: "Issue resolved.",
          title: "New Title",
          description: "New Desc",
          category: "Editor",
          githubRepo: "VariaMos/VariaMosAdmin",
        });

      expect(res.status).toBe(200);
      expect(res.body.data.status).toBe("closed");
      expect(mockBugLifecycleUseCase.updateStatus).toHaveBeenCalledWith(
        expect.objectContaining({
          transactionId: "updateStatus",
          data: {
            id: "4c1f8a2e-6b3d-4e5f-9a7c-1d2e3f4a5b6c",
            status: "closed",
            comment: "Issue resolved.",
            adminId: "admin-123",
            title: "New Title",
            description: "New Desc",
            priority: undefined,
            category: "Editor",
            githubRepo: "VariaMos/VariaMosAdmin",
          },
        }),
      );
    });

    it("passes a critical severity and the component on approval", async () => {
      mockBugLifecycleUseCase.updateStatus.mockResolvedValue(
        new ResponseModel<Bug>("tx-id").withResponse(
          Bug.builder().setId("4c1f8a2e-6b3d-4e5f-9a7c-1d2e3f4a5b6c").build(),
        ),
      );

      await request(app)
        .post("/bugs/4c1f8a2e-6b3d-4e5f-9a7c-1d2e3f4a5b6c/status")
        .send({ status: "open", priority: "critical", component: "model" });

      expect(mockBugLifecycleUseCase.updateStatus).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            priority: "critical",
            component: "model",
          }),
        }),
      );
    });

    it("should return 500 when update status throws", async () => {
      mockBugLifecycleUseCase.updateStatus.mockRejectedValue(
        new Error("Update failed"),
      );

      const res = await request(app)
        .post("/bugs/4c1f8a2e-6b3d-4e5f-9a7c-1d2e3f4a5b6c/status")
        .send({ status: "closed" });

      expect(res.status).toBe(500);
      expect(res.body).toMatchObject({
        errorCode: DomainErrorCodes.SYSTEM_ERROR,
        message: INTERNAL_ERROR_MESSAGE,
      });
      expect(JSON.stringify(res.body)).not.toContain("Update failed");
    });
  });

  describe("POST /bugs/:id/reject exception routing", () => {
    it("should return 500 when rejectBug throws exception", async () => {
      mockBugLifecycleUseCase.rejectBug.mockRejectedValue(
        new Error("Reject exception"),
      );

      const res = await request(app)
        .post("/bugs/4c1f8a2e-6b3d-4e5f-9a7c-1d2e3f4a5b6c/reject")
        .send();

      expect(res.status).toBe(500);
      expect(res.body).toMatchObject({
        errorCode: DomainErrorCodes.SYSTEM_ERROR,
        message: INTERNAL_ERROR_MESSAGE,
      });
      expect(JSON.stringify(res.body)).not.toContain("Reject exception");
    });
  });

  describe("POST /bugs/:id/restore exception routing", () => {
    it("should return 500 when restoreBug throws exception", async () => {
      mockBugLifecycleUseCase.restoreBug.mockRejectedValue(
        new Error("Restore exception"),
      );

      const res = await request(app)
        .post("/bugs/4c1f8a2e-6b3d-4e5f-9a7c-1d2e3f4a5b6c/restore")
        .send();

      expect(res.status).toBe(500);
      expect(res.body).toMatchObject({
        errorCode: DomainErrorCodes.SYSTEM_ERROR,
        message: INTERNAL_ERROR_MESSAGE,
      });
      expect(JSON.stringify(res.body)).not.toContain("Restore exception");
    });
  });

  describe("GET /bugs error routing", () => {
    it("should return 500 when queryBugs throws an exception", async () => {
      mockBugQueryUseCase.queryBugs.mockRejectedValue(
        new Error("Query exception"),
      );

      const res = await request(app).get("/bugs");

      expect(res.status).toBe(500);
      expect(res.body).toMatchObject({
        errorCode: DomainErrorCodes.SYSTEM_ERROR,
        message: INTERNAL_ERROR_MESSAGE,
      });
      expect(JSON.stringify(res.body)).not.toContain("Query exception");
    });
  });

  describe("GET /bugs/local error routing", () => {
    it("should return 500 when queryLocalBugs throws an exception", async () => {
      mockBugQueryUseCase.queryLocalBugs.mockRejectedValue(
        new Error("Query local exception"),
      );

      const res = await request(app).get("/bugs/local");

      expect(res.status).toBe(500);
      expect(res.body).toMatchObject({
        errorCode: DomainErrorCodes.SYSTEM_ERROR,
        message: INTERNAL_ERROR_MESSAGE,
      });
      expect(JSON.stringify(res.body)).not.toContain("Query local exception");
    });
  });

  describe("Multer and Error Mapping integration", () => {
    it("should map default success case when no error code is present", async () => {
      mockBugQueryUseCase.queryBugs.mockResolvedValue(
        new ResponseModel<Bug[]>("tx-id").withResponse([]),
      );
      const res = await request(app).get("/bugs");
      expect(res.status).toBe(200);
    });

    it("should map defined domain error string to correct status code", async () => {
      mockBugQueryUseCase.queryBugs.mockResolvedValue(
        new ResponseModel<Bug[]>("tx-id").withError(
          DomainErrorCodes.UNAUTHORIZED_ACCESS,
          "Unauthorized",
        ),
      );
      const res = await request(app).get("/bugs");
      expect(res.status).toBe(401);
    });

    it("should fall back to 500 when error code string is unknown", async () => {
      mockBugQueryUseCase.queryBugs.mockResolvedValue(
        new ResponseModel<Bug[]>("tx-id").withError(
          "UNKNOWN_ERR" as unknown as DomainErrorCodes,
          "Error",
        ),
      );
      const res = await request(app).get("/bugs");
      expect(res.status).toBe(500);
    });

    it("should answer 500 for a numeric code outside the enumeration", async () => {
      mockBugQueryUseCase.queryBugs.mockResolvedValue(
        new ResponseModel<Bug[]>("tx-id").withError(
          "418" as unknown as DomainErrorCodes,
          "Teapot",
        ),
      );
      const res = await request(app).get("/bugs");
      expect(res.status).toBe(500);
    });

    it("should not take a numeric string code as a status", async () => {
      mockBugQueryUseCase.queryBugs.mockResolvedValue(
        new ResponseModel<Bug[]>("tx-id").withError(
          "404" as unknown as DomainErrorCodes,
          "Not found",
        ),
      );
      const res = await request(app).get("/bugs");
      expect(res.status).toBe(500);
    });
  });

  describe("POST /bugs/sync integration and exceptions", () => {
    it("should complete synchronization successfully", async () => {
      mockBugSyncUseCase.syncBugs.mockResolvedValue(
        new ResponseModel<void>("tx-id").withResponse(undefined),
      );

      const res = await request(app).post("/bugs/sync").send();

      expect(res.status).toBe(200);
      expect(res.body.message).toContain(
        "synchronization completed successfully",
      );
      expect(mockBugSyncUseCase.syncBugs).toHaveBeenCalledWith(
        expect.objectContaining({
          transactionId: "syncBugs",
          actorId: "admin-123",
        }),
      );
    });

    it("should return error if token is missing", async () => {
      mockBugSyncUseCase.syncBugs.mockResolvedValue(
        new ResponseModel<void>("tx-id").withError(
          DomainErrorCodes.INVALID_INPUT,
          "GitHub Sync is not configured.",
        ),
      );

      const res = await request(app).post("/bugs/sync").send();

      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({
        errorCode: DomainErrorCodes.INVALID_INPUT,
        message: "GitHub Sync is not configured.",
      });
    });

    it("should return 500 when syncBugs throws an exception", async () => {
      mockBugSyncUseCase.syncBugs.mockRejectedValue(
        new Error("Sync exception"),
      );

      const res = await request(app).post("/bugs/sync").send();

      expect(res.status).toBe(500);
      expect(res.body).toMatchObject({
        errorCode: DomainErrorCodes.SYSTEM_ERROR,
        message: INTERNAL_ERROR_MESSAGE,
      });
      expect(JSON.stringify(res.body)).not.toContain("Sync exception");
    });
  });

  describe("Guest access (missing user session)", () => {
    let guestApp: express.Application;

    beforeEach(() => {
      guestApp = express();
      guestApp.use(cookieParser());
      guestApp.use(express.json());
      const noAuth: RequestHandler = (_req, _res, next) => next();
      guestApp.use(
        "/bugs",
        createBugRouter({
          bugSubmissionUseCase: mockBugSubmissionUseCase,
          bugLifecycleUseCase: mockBugLifecycleUseCase,
          bugSyncUseCase: mockBugSyncUseCase,
          bugQueryUseCase: mockBugQueryUseCase,
          bugAttachmentUseCase: mockBugAttachmentUseCase,
          upload: mockUpload,
          authMiddleware: noAuth,
          bugAssignmentUseCase: mockBugAssignmentUseCase,
        }),
      );
      mockValidateSession.mockReset();
    });

    it("should handle request with undefined user session in POST /bugs", async () => {
      const newBug = Bug.builder().setId("local-guest").build();
      mockBugSubmissionUseCase.createBug.mockResolvedValue(
        new ResponseModel<Bug>("tx-id").withResponse(newBug),
      );

      const res = await request(guestApp).post("/bugs").send({
        title: "Guest UI Crash",
        description: "Desc",
        category: "Editor",
      });

      expect(res.status).toBe(201);
      expect(mockValidateSession).not.toHaveBeenCalled();
      expect(loggedText()).not.toContain("Extracted token");
      expect(mockBugSubmissionUseCase.createBug).toHaveBeenCalledWith(
        expect.objectContaining({
          transactionId: "createBug",
          data: expect.objectContaining({
            createdById: undefined,
          }),
        }),
      );
    });

    it("should extract and resolve user from cookie authToken", async () => {
      const newBug = Bug.builder().setId("local-cookie").build();
      mockBugSubmissionUseCase.createBug.mockResolvedValue(
        new ResponseModel<Bug>("tx-id").withResponse(newBug),
      );
      mockValidateSession.mockResolvedValue({
        data: { sub: "user-via-cookie" },
      });

      const res = await request(guestApp)
        .post("/bugs")
        .set("Cookie", ["authToken=my-cool-cookie-token"])
        .send({
          title: "Cookie UI Crash",
          description: "Desc",
          category: "Editor",
        });

      expect(res.status).toBe(201);
      expect(mockValidateSession).toHaveBeenCalledWith("my-cool-cookie-token");
      expect(loggedText()).not.toContain("my-cool-cookie");
      expect(loggedText()).not.toContain("Session validation result");
      expect(mockLoggerErr).not.toHaveBeenCalled();
      expect(mockBugSubmissionUseCase.createBug).toHaveBeenCalledWith(
        expect.objectContaining({
          transactionId: "createBug",
          data: expect.objectContaining({
            createdById: "user-via-cookie",
          }),
        }),
      );
    });

    it("should extract and resolve user from Authorization header", async () => {
      const newBug = Bug.builder().setId("local-header").build();
      mockBugSubmissionUseCase.createBug.mockResolvedValue(
        new ResponseModel<Bug>("tx-id").withResponse(newBug),
      );
      mockValidateSession.mockResolvedValue({
        data: { sub: "user-via-header" },
      });

      const res = await request(guestApp)
        .post("/bugs")
        .set("Authorization", "Bearer my-cool-header-token")
        .send({
          title: "Header UI Crash",
          description: "Desc",
          category: "Editor",
        });

      expect(res.status).toBe(201);
      expect(mockValidateSession).toHaveBeenCalledWith("my-cool-header-token");
      expect(loggedText()).not.toContain("my-cool-header");
      expect(loggedText()).not.toContain("user-via-header");
      expect(mockLoggerErr).not.toHaveBeenCalled();
      expect(mockBugSubmissionUseCase.createBug).toHaveBeenCalledWith(
        expect.objectContaining({
          transactionId: "createBug",
          data: expect.objectContaining({
            createdById: "user-via-header",
          }),
        }),
      );
    });

    it("should gracefully handle validateSession exception", async () => {
      const newBug = Bug.builder().setId("local-error").build();
      mockBugSubmissionUseCase.createBug.mockResolvedValue(
        new ResponseModel<Bug>("tx-id").withResponse(newBug),
      );
      mockValidateSession.mockRejectedValue(
        new Error("Session validation error"),
      );

      const res = await request(guestApp)
        .post("/bugs")
        .set("Authorization", "Bearer bad-token")
        .send({
          title: "Error UI Crash",
          description: "Desc",
          category: "Editor",
        });

      expect(res.status).toBe(201);
      expect(mockValidateSession).toHaveBeenCalledWith("bad-token");
      expect(mockLoggerErr).toHaveBeenCalledWith(
        expect.stringContaining("POST /bugs: Error during session validation:"),
      );
      // Fall back to guest (createdById is undefined)
      expect(mockBugSubmissionUseCase.createBug).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            createdById: undefined,
          }),
        }),
      );
    });

    it("should handle session validation returning null or empty data", async () => {
      const newBug = Bug.builder().setId("local-guest").build();
      mockBugSubmissionUseCase.createBug.mockResolvedValue(
        new ResponseModel<Bug>("tx-id").withResponse(newBug),
      );
      mockValidateSession.mockResolvedValue(null);

      const res = await request(guestApp)
        .post("/bugs")
        .set("Authorization", "Bearer token-no-data")
        .send({
          title: "Guest UI Crash",
          description: "Desc",
          category: "Editor",
        });

      expect(res.status).toBe(201);
      expect(mockValidateSession).toHaveBeenCalledWith("token-no-data");
      expect(mockLoggerErr).not.toHaveBeenCalled();
      expect(mockBugSubmissionUseCase.createBug).toHaveBeenCalledWith(
        expect.objectContaining({
          transactionId: "createBug",
          data: expect.objectContaining({
            createdById: undefined,
          }),
        }),
      );
    });

    it("should handle session validation returning data without id or sub", async () => {
      const newBug = Bug.builder().setId("local-guest").build();
      mockBugSubmissionUseCase.createBug.mockResolvedValue(
        new ResponseModel<Bug>("tx-id").withResponse(newBug),
      );
      mockValidateSession.mockResolvedValue({
        data: {},
      });

      const res = await request(guestApp)
        .post("/bugs")
        .set("Authorization", "Bearer token-empty-data")
        .send({
          title: "Guest UI Crash",
          description: "Desc",
          category: "Editor",
        });

      expect(res.status).toBe(201);
      expect(mockValidateSession).toHaveBeenCalledWith("token-empty-data");
      expect(mockLoggerErr).not.toHaveBeenCalled();
      expect(mockBugSubmissionUseCase.createBug).toHaveBeenCalledWith(
        expect.objectContaining({
          transactionId: "createBug",
          data: expect.objectContaining({
            createdById: undefined,
          }),
        }),
      );
    });

    it("should handle session validation returning an empty sub", async () => {
      const newBug = Bug.builder().setId("local-guest").build();
      mockBugSubmissionUseCase.createBug.mockResolvedValue(
        new ResponseModel<Bug>("tx-id").withResponse(newBug),
      );
      mockValidateSession.mockResolvedValue({
        data: { sub: "" },
      });

      const res = await request(guestApp)
        .post("/bugs")
        .set("Authorization", "Bearer token-empty-string-id")
        .send({
          title: "Guest UI Crash",
          description: "Desc",
          category: "Editor",
        });

      expect(res.status).toBe(201);
      expect(mockValidateSession).toHaveBeenCalledWith("token-empty-string-id");
      expect(mockLoggerErr).not.toHaveBeenCalled();
      expect(mockBugSubmissionUseCase.createBug).toHaveBeenCalledWith(
        expect.objectContaining({
          transactionId: "createBug",
          data: expect.objectContaining({
            createdById: undefined,
          }),
        }),
      );
    });
  });

  describe("Bug Attachments Integration Tests", () => {
    describe("POST /bugs/:id/attachments", () => {
      it("should successfully upload and add an attachment to a bug", async () => {
        mockBugAttachmentUseCase.addAttachment.mockResolvedValue(
          new ResponseModel<BugAttachment>("tx-id").withResponse(
            BugAttachment.builder()
              .setId(1)
              .setFilePath("/uploads/test-image.png")
              .setFileType("image/png")
              .setBugId("4c1f8a2e-6b3d-4e5f-9a7c-1d2e3f4a5b6c")
              .build(),
          ),
        );

        const res = await request(app)
          .post("/bugs/4c1f8a2e-6b3d-4e5f-9a7c-1d2e3f4a5b6c/attachments")
          .attach("file", Buffer.from("fake png"), "test-image.png");

        expect(res.status).toBe(201);
        expect(res.body.data.id).toBe(1);
        expect(mockBugAttachmentUseCase.addAttachment).toHaveBeenCalledWith(
          expect.objectContaining({
            transactionId: "addAttachment",
            actorId: "admin-123",
            data: expect.objectContaining({
              bugId: "4c1f8a2e-6b3d-4e5f-9a7c-1d2e3f4a5b6c",
              file: expect.objectContaining({
                originalName: "test-image.png",
              }),
            }),
          }),
        );
      });

      it("should handle unexpected errors during attachment upload and return 500", async () => {
        mockBugAttachmentUseCase.addAttachment.mockRejectedValue(
          new Error("Upload failed"),
        );

        const res = await request(app)
          .post("/bugs/4c1f8a2e-6b3d-4e5f-9a7c-1d2e3f4a5b6c/attachments")
          .attach("file", Buffer.from("fake png"), "test-image.png");

        expect(res.status).toBe(500);
        expect(res.body).toMatchObject({
          errorCode: DomainErrorCodes.SYSTEM_ERROR,
          message: INTERNAL_ERROR_MESSAGE,
        });
        expect(JSON.stringify(res.body)).not.toContain("Upload failed");
      });

      it("should return 400 when no file is attached", async () => {
        const res = await request(app)
          .post("/bugs/4c1f8a2e-6b3d-4e5f-9a7c-1d2e3f4a5b6c/attachments")
          .send();

        expect(res.status).toBe(400);
        expect(res.body).toMatchObject({
          errorCode: DomainErrorCodes.INVALID_INPUT,
          message: "File attachment is required.",
        });
      });
    });

    describe("DELETE /bugs/attachments/:id", () => {
      it("should successfully delete an attachment", async () => {
        mockBugAttachmentUseCase.deleteAttachment.mockResolvedValue(
          new ResponseModel<void>("tx-id").withResponse(undefined),
        );

        const res = await request(app).delete("/bugs/attachments/1");

        expect(res.status).toBe(200);
        expect(mockBugAttachmentUseCase.deleteAttachment).toHaveBeenCalledWith(
          expect.objectContaining({
            transactionId: "deleteAttachment",
            data: "1",
            actorId: "admin-123",
          }),
        );
      });

      it("should handle unexpected errors during attachment deletion and return 500", async () => {
        mockBugAttachmentUseCase.deleteAttachment.mockRejectedValue(
          new Error("Delete failed"),
        );

        const res = await request(app).delete("/bugs/attachments/1");

        expect(res.status).toBe(500);
        expect(res.body).toMatchObject({
          errorCode: DomainErrorCodes.SYSTEM_ERROR,
          message: INTERNAL_ERROR_MESSAGE,
        });
        expect(JSON.stringify(res.body)).not.toContain("Delete failed");
      });
    });
  });

  describe("Bug Notes Integration Tests", () => {
    describe("POST /bugs/:id/notes", () => {
      it("should successfully create a new note for a bug", async () => {
        mockBugAttachmentUseCase.createNote.mockResolvedValue(
          new ResponseModel<BugNote>("tx-id").withResponse(
            BugNote.builder()
              .setId(10)
              .setBugId("4c1f8a2e-6b3d-4e5f-9a7c-1d2e3f4a5b6c")
              .setBody("Hello note")
              .setAuthorId("admin-123")
              .build(),
          ),
        );

        const res = await request(app)
          .post("/bugs/4c1f8a2e-6b3d-4e5f-9a7c-1d2e3f4a5b6c/notes")
          .send({ body: "Hello note" });

        expect(res.status).toBe(201);
        expect(res.body.data.id).toBe(10);
        expect(mockBugAttachmentUseCase.createNote).toHaveBeenCalledWith(
          expect.objectContaining({
            transactionId: "createBugNote",
            actorId: "admin-123",
            data: {
              bugId: "4c1f8a2e-6b3d-4e5f-9a7c-1d2e3f4a5b6c",
              body: "Hello note",
              authorId: "admin-123",
            },
          }),
        );
      });

      it("should handle unexpected errors during note creation and return 500", async () => {
        mockBugAttachmentUseCase.createNote.mockRejectedValue(
          new Error("Note creation failed"),
        );

        const res = await request(app)
          .post("/bugs/4c1f8a2e-6b3d-4e5f-9a7c-1d2e3f4a5b6c/notes")
          .send({ body: "Hello note" });

        expect(res.status).toBe(500);
        expect(res.body).toMatchObject({
          errorCode: DomainErrorCodes.SYSTEM_ERROR,
          message: INTERNAL_ERROR_MESSAGE,
        });
        expect(JSON.stringify(res.body)).not.toContain("Note creation failed");
      });
    });

    describe("GET /bugs/:id/notes", () => {
      it("should successfully fetch notes for a bug", async () => {
        mockBugQueryUseCase.queryNotes.mockResolvedValue(
          new ResponseModel<BugNote[]>("tx-id").withResponse([
            BugNote.builder().setId(10).setBody("Hello note").build(),
          ]),
        );

        const res = await request(app).get(
          "/bugs/4c1f8a2e-6b3d-4e5f-9a7c-1d2e3f4a5b6c/notes",
        );

        expect(res.status).toBe(200);
        expect(res.body.data).toHaveLength(1);
        expect(res.body.data[0].id).toBe(10);
        expect(mockBugQueryUseCase.queryNotes).toHaveBeenCalledWith(
          expect.objectContaining({
            transactionId: "queryBugNotes",
            data: "4c1f8a2e-6b3d-4e5f-9a7c-1d2e3f4a5b6c",
          }),
        );
      });

      it("should handle unexpected errors during notes query and return 500", async () => {
        mockBugQueryUseCase.queryNotes.mockRejectedValue(
          new Error("Notes query failed"),
        );
        const res = await request(app).get(
          "/bugs/4c1f8a2e-6b3d-4e5f-9a7c-1d2e3f4a5b6c/notes",
        );

        expect(res.status).toBe(500);
        expect(res.body).toMatchObject({
          errorCode: DomainErrorCodes.SYSTEM_ERROR,
          message: INTERNAL_ERROR_MESSAGE,
        });
        expect(JSON.stringify(res.body)).not.toContain("Notes query failed");
      });
    });
  });
});

describe("BugRouter upload limits and anonymous files", () => {
  // Same limits as the production upload configured in src/index.ts
  const limitedUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_ATTACHMENT_SIZE_BYTES, files: 1 },
  });
  // Each request whose file the upload reads into memory
  const fileReads = vi.fn();
  const spiedUpload = {
    single: (field: string): RequestHandler => {
      const read = limitedUpload.single(field);
      return (req, res, next) => {
        fileReads();
        read(req, res, next);
      };
    },
    none: () => limitedUpload.none(),
  };
  let limitedApp: express.Application;

  beforeEach(() => {
    vi.clearAllMocks();
    mockValidateSession.mockReset();
    limitedApp = express();
    limitedApp.use(cookieParser());
    limitedApp.use(
      "/bugs",
      createBugRouter({
        bugSubmissionUseCase: mockBugSubmissionUseCase,
        bugLifecycleUseCase: mockBugLifecycleUseCase,
        bugSyncUseCase: mockBugSyncUseCase,
        bugQueryUseCase: mockBugQueryUseCase,
        bugAttachmentUseCase: mockBugAttachmentUseCase,
        upload: spiedUpload,
        authMiddleware: mockAuth,
        bugAssignmentUseCase: mockBugAssignmentUseCase,
      }),
    );
    mockBugSubmissionUseCase.createBug.mockResolvedValue(
      new ResponseModel<Bug>("tx-id").withResponse(
        Bug.builder().setId("4c1f8a2e-6b3d-4e5f-9a7c-1d2e3f4a5b6c").build(),
      ),
    );
  });

  const bugFields = (req: request.Test) =>
    req
      .field("title", "Bug")
      .field("description", "Desc")
      .field("category", "Editor");

  it("should answer 413 for a file over the size limit, without calling the use case", async () => {
    mockValidateSession.mockResolvedValue({ data: { sub: "user-1" } });
    const tooLarge = Buffer.alloc(MAX_ATTACHMENT_SIZE_BYTES + 1, 0x41);

    const res = await bugFields(
      request(limitedApp)
        .post("/bugs")
        .set("Authorization", "Bearer token")
        .attach("file", tooLarge, "big.log"),
    );

    expect(res.status).toBe(413);
    expect(res.body.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
    expect(res.body.message).toBe("The file exceeds the 5 MB limit.");
    expect(mockBugSubmissionUseCase.createBug).not.toHaveBeenCalled();
  });

  it("should accept a file at exactly the size limit", async () => {
    mockValidateSession.mockResolvedValue({ data: { sub: "user-1" } });
    const atLimit = Buffer.alloc(MAX_ATTACHMENT_SIZE_BYTES, 0x41);

    const res = await bugFields(
      request(limitedApp)
        .post("/bugs")
        .set("Authorization", "Bearer token")
        .attach("file", atLimit, "big.log"),
    );

    expect(res.status).toBe(201);
    expect(mockBugSubmissionUseCase.createBug).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          createdById: "user-1",
          file: {
            // Its size, not its 5 MB of content, keeps a failure readable
            content: expect.objectContaining({
              length: MAX_ATTACHMENT_SIZE_BYTES,
            }),
            originalName: "big.log",
          },
        }),
      }),
    );
  });

  it("should answer 400 when more than one file is sent", async () => {
    mockValidateSession.mockResolvedValue({ data: { sub: "user-1" } });

    const res = await bugFields(
      request(limitedApp)
        .post("/bugs")
        .set("Authorization", "Bearer token")
        .attach("file", PNG_BYTES, "a.png")
        .attach("file", PNG_BYTES, "b.png"),
    );

    expect(res.status).toBe(400);
    expect(res.body.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
    expect(mockBugSubmissionUseCase.createBug).not.toHaveBeenCalled();
  });

  it("should answer 400 for a file sent under another field name", async () => {
    mockValidateSession.mockResolvedValue({ data: { sub: "user-1" } });

    const res = await bugFields(
      request(limitedApp)
        .post("/bugs")
        .set("Authorization", "Bearer token")
        .attach("other", PNG_BYTES, "a.png"),
    );

    expect(res.status).toBe(400);
    expect(mockBugSubmissionUseCase.createBug).not.toHaveBeenCalled();
  });

  it("should refuse a file from a visitor without any session", async () => {
    const res = await bugFields(
      request(limitedApp).post("/bugs").attach("file", PNG_BYTES, "a.png"),
    ).field("reporterEmail", "visitor@example.com");

    expect(res.status).toBe(401);
    expect(res.body.errorCode).toBe(DomainErrorCodes.UNAUTHORIZED_ACCESS);
    expect(mockBugSubmissionUseCase.createBug).not.toHaveBeenCalled();
  });

  it("reads no file from a visitor without session, whatever its size (EV-145, MET-24)", async () => {
    const res = await bugFields(
      request(limitedApp)
        .post("/bugs")
        .attach(
          "file",
          Buffer.alloc(MAX_ATTACHMENT_SIZE_BYTES + 1024, 1),
          "big.png",
        ),
    );

    // Refused for the session before any size is known: no 413
    expect(res.status).toBe(401);
    expect(fileReads).not.toHaveBeenCalled();
    expect(mockBugSubmissionUseCase.createBug).not.toHaveBeenCalled();
  });

  it("reads the file once the session is known", async () => {
    mockValidateSession.mockResolvedValue({ data: { sub: "user-1" } });

    const res = await bugFields(
      request(limitedApp)
        .post("/bugs")
        .set("Authorization", "Bearer token")
        .attach("file", PNG_BYTES, "a.png"),
    );

    expect(res.status).toBe(201);
    expect(fileReads).toHaveBeenCalledTimes(1);
    expect(mockValidateSession).toHaveBeenCalledTimes(1);
  });

  it("should refuse a file when the session token is invalid", async () => {
    mockValidateSession.mockResolvedValue(null);

    const res = await bugFields(
      request(limitedApp)
        .post("/bugs")
        .set("Authorization", "Bearer expired")
        .attach("file", PNG_BYTES, "a.png"),
    ).field("reporterEmail", "visitor@example.com");

    expect(res.status).toBe(401);
    expect(mockBugSubmissionUseCase.createBug).not.toHaveBeenCalled();
  });

  it("should still accept a report without file from a visitor without session", async () => {
    const res = await bugFields(request(limitedApp).post("/bugs")).field(
      "reporterEmail",
      "visitor@example.com",
    );

    expect(res.status).toBe(201);
    expect(mockBugSubmissionUseCase.createBug).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ createdById: undefined, file: null }),
      }),
    );
  });

  it("should accept a file from a guest or user session", async () => {
    mockValidateSession.mockResolvedValue({ data: { sub: "guest-42" } });

    const res = await bugFields(
      request(limitedApp)
        .post("/bugs")
        .set("Cookie", ["authToken=guest-token"])
        .attach("file", PNG_BYTES, "a.png"),
    );

    expect(res.status).toBe(201);
    expect(mockBugSubmissionUseCase.createBug).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ createdById: "guest-42" }),
      }),
    );
    expect(loggedText()).not.toContain("guest-token");
  });

  it("should answer 413 on the attachments route for a file over the limit", async () => {
    const res = await request(limitedApp)
      .post("/bugs/4c1f8a2e-6b3d-4e5f-9a7c-1d2e3f4a5b6c/attachments")
      .attach("file", Buffer.alloc(MAX_ATTACHMENT_SIZE_BYTES + 1), "big.log");

    expect(res.status).toBe(413);
    expect(mockBugAttachmentUseCase.addAttachment).not.toHaveBeenCalled();
  });

  it("should map an unsupported file type from the use case to 400", async () => {
    mockBugAttachmentUseCase.addAttachment.mockResolvedValue(
      new ResponseModel<BugAttachment>("tx-id").withError(
        DomainErrorCodes.INVALID_INPUT,
        "Unsupported file type.",
      ),
    );

    const res = await request(limitedApp)
      .post("/bugs/4c1f8a2e-6b3d-4e5f-9a7c-1d2e3f4a5b6c/attachments")
      .attach("file", Buffer.from("<html></html>"), "page.png");

    expect(res.status).toBe(400);
  });
});

// A malformed id reached PostgreSQL and answered 500 (EV-94 V3c): each bug
// route now reads its id first, as the other routes do
describe("bug routes with a malformed id", () => {
  const ANY_BUG = "4c1f8a2e-6b3d-4e5f-9a7c-1d2e3f4a5b6c";
  const useCases = [
    mockBugQueryUseCase,
    mockBugLifecycleUseCase,
    mockBugAttachmentUseCase,
    mockBugAssignmentUseCase,
  ];
  const calledUseCases = () =>
    useCases.flatMap((useCase) =>
      Object.values(useCase).filter(
        (method) => vi.isMockFunction(method) && method.mock.calls.length > 0,
      ),
    );

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    ["get", "/bugs/not-a-uuid/history", "bugId"],
    ["post", "/bugs/not-a-uuid/status", "bugId"],
    ["post", "/bugs/not-a-uuid/restore", "bugId"],
    ["post", "/bugs/not-a-uuid/reject", "bugId"],
    ["post", `/bugs/${ANY_BUG.slice(0, -1)}/attachments`, "bugId"],
    ["post", "/bugs/1/notes", "bugId"],
    ["get", `/bugs/{${ANY_BUG}}/notes`, "bugId"],
    ["put", "/bugs/not-a-uuid/assignees", "bugId"],
    ["delete", "/bugs/attachments/3.5", "attachmentId"],
  ] as const)(
    "%s %s answers 400 without a use case",
    async (method, path, name) => {
      const res = await request(app)[method](path).send({});

      expect(res.status).toBe(400);
      expect(res.body.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
      expect(res.body.message).toBe(`${name} is not a valid id.`);
      expect(calledUseCases()).toEqual([]);
    },
  );

  it("reads a bug id in capitals as the same bug", async () => {
    mockBugQueryUseCase.queryHistory.mockResolvedValue(
      new ResponseModel<BugStatusLog[]>("tx-id").withResponse([]),
    );

    const res = await request(app).get(
      `/bugs/${ANY_BUG.toUpperCase()}/history`,
    );

    expect(res.status).toBe(200);
    expect(mockBugQueryUseCase.queryHistory).toHaveBeenCalledWith(
      expect.objectContaining({ data: ANY_BUG }),
    );
  });

  it("reads an attachment id written with leading zeros as its number", async () => {
    mockBugAttachmentUseCase.deleteAttachment.mockResolvedValue(
      new ResponseModel<void>("tx-id"),
    );

    const res = await request(app).delete("/bugs/attachments/007");

    expect(res.status).toBe(200);
    expect(mockBugAttachmentUseCase.deleteAttachment).toHaveBeenCalledWith(
      expect.objectContaining({ data: "7" }),
    );
  });
});
