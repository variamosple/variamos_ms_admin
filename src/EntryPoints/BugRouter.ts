import { hasPermissions } from "@variamosple/variamos-security";
import {
  type Request,
  type RequestHandler,
  type Response,
  Router,
} from "express";
import HttpStatusCodes from "#src/common/HttpStatusCodes.js";
import { Bug } from "#src/Domain/Bug/Entity/Bug.js";
import { BugFilter } from "#src/Domain/Bug/Entity/BugFilter.js";
import {
  type BugPriorityValue,
  isBugPriority,
} from "#src/Domain/Bug/Entity/BugPriority.js";
import type { BugAssignmentUseCase } from "#src/Domain/Bug/UseCase/BugAssignmentUseCase.js";
import type { BugQueryUseCase } from "#src/Domain/Bug/UseCase/BugQueryUseCase.js";
import type { BugSubmissionUseCase } from "#src/Domain/Bug/UseCase/BugSubmissionUseCase.js";
import { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import { fieldOf } from "#src/Domain/Core/Value/fieldOf.js";
import { actorOf } from "./actor.js";
import { bugCreateBody } from "./adminRequestBodies.js";
import { addBugFollowUpRoutes } from "./BugFollowUpRoutes.js";
import {
  acceptSingleFile,
  type BugRouterDependencies,
  toUploadedFile,
} from "./bugRouteSupport.js";
import { mapDomainErrorToHttpStatus } from "./errorMapper.js";
import { sendError } from "./errorResponse.js";
import { queryText } from "./queryText.js";
import { checkedBody, validBody } from "./requestBody.js";
import { sessionAccountIdOf } from "./sessionAccount.js";

/** A list of account ids, each a non-empty string. */
const isAccountIdList = (value: unknown): value is string[] =>
  Array.isArray(value) &&
  value.every((id) => typeof id === "string" && id.length > 0);

/**
 * Only moderators (bugs::update) see the personal data of a report in the
 * lists: the reporter e-mails (SEC-BE-10; the name stays), and the title and
 * text first reported, which an administrator rewords to take such data out
 * before publishing (EV-19, MET-27).
 */
function maskReporterData(
  req: Request,
  bugs: Bug[] | null | undefined,
): Bug[] | null | undefined {
  const permissions = req.user?.permissions ?? [];
  if (!bugs || permissions.includes("bugs::update")) return bugs;
  return bugs.map(
    (bug) =>
      // Rebuilt as the repository builds it, so that the copy stays a Bug;
      // without the originals, the constructor leaves reworded out too
      new Bug(
        Object.assign(Bug.builder(), bug, {
          reporterEmail: undefined,
          createdBy: bug.createdBy && { ...bug.createdBy, email: undefined },
          updatedBy: bug.updatedBy && { ...bug.updatedBy, email: undefined },
          originalTitle: undefined,
          originalDescription: undefined,
        }),
      ),
  );
}

const DEFAULT_PAGE_SIZE = 20;

const MAX_PAGE_SIZE = 100;

/** The page of a bug list, or null when the query string asks for none valid. */
function pageOf(
  query: Request["query"],
): { pageNumber: number; pageSize: number } | null {
  const read = (value: unknown, fallback: number, max: number) => {
    if (value === undefined || value === "") return fallback;
    const parsed = Number(value);
    return typeof value === "string" &&
      Number.isInteger(parsed) &&
      parsed >= 1 &&
      parsed <= max
      ? parsed
      : null;
  };
  const pageNumber = read(query.pageNumber, 1, Number.MAX_SAFE_INTEGER);
  const pageSize = read(query.pageSize, DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE);
  return pageNumber === null || pageSize === null
    ? null
    : { pageNumber, pageSize };
}

function sendInvalidPage(res: Response, transactionId: string): void {
  res
    .status(HttpStatusCodes.BAD_REQUEST)
    .json(
      new ResponseModel(transactionId).withError(
        DomainErrorCodes.INVALID_INPUT,
        `pageNumber and pageSize are whole numbers from 1, pageSize at most ${MAX_PAGE_SIZE}.`,
      ),
    );
}

const queryBugs =
  (bugQueryUseCase: BugQueryUseCase): RequestHandler =>
  async (req: Request, res: Response) => {
    const transactionId = "queryBugs";
    const page = pageOf(req.query);
    if (!page) {
      sendInvalidPage(res, transactionId);
      return;
    }
    const { repo, status, priority, search, assignee, component } = req.query;
    try {
      const filter = new BugFilter({
        repo: queryText(repo),
        status: queryText(status),
        priority: queryText(priority),
        search: queryText(search),
        assigneeId:
          typeof assignee === "string" && assignee ? assignee : undefined,
        component: queryText(component),
        pageNumber: page.pageNumber,
        pageSize: page.pageSize,
      });
      const request = new RequestModel<BugFilter>(transactionId, filter);
      const response = await bugQueryUseCase.queryBugs(request);
      response.data = maskReporterData(req, response.data);

      const code = mapDomainErrorToHttpStatus(response.errorCode);
      res.status(code).json(response);
    } catch (error) {
      sendError(res, error, transactionId);
    }
  };

const queryLocalBugs =
  (bugQueryUseCase: BugQueryUseCase): RequestHandler =>
  async (req: Request, res: Response) => {
    const transactionId = "queryLocalBugs";
    const page = pageOf(req.query);
    if (!page) {
      sendInvalidPage(res, transactionId);
      return;
    }
    const { repo, status, priority, search, component } = req.query;
    try {
      const filter = new BugFilter({
        repo: queryText(repo),
        status: queryText(status),
        priority: queryText(priority),
        search: queryText(search),
        component: queryText(component),
        pageNumber: page.pageNumber,
        pageSize: page.pageSize,
      });
      const request = new RequestModel<BugFilter>(transactionId, filter);
      const response = await bugQueryUseCase.queryLocalBugs(request);
      response.data = maskReporterData(req, response.data);

      const code = mapDomainErrorToHttpStatus(response.errorCode);
      res.status(code).json(response);
    } catch (error) {
      sendError(res, error, transactionId);
    }
  };

const queryAssignableUsers =
  (bugAssignmentUseCase: BugAssignmentUseCase): RequestHandler =>
  async (_req: Request, res: Response) => {
    const transactionId = "queryAssignableUsers";
    try {
      const response = await bugAssignmentUseCase.queryAssignableUsers(
        new RequestModel<void>(transactionId),
      );
      const code = mapDomainErrorToHttpStatus(response.errorCode);
      res.status(code).json(response);
    } catch (error) {
      sendError(res, error, transactionId);
    }
  };

const setBugAssignees =
  (
    bugAssignmentUseCase: BugAssignmentUseCase,
  ): RequestHandler<{ id: string }> =>
  async (req: Request<{ id: string }>, res: Response) => {
    const transactionId = "setBugAssignees";
    const userIds: unknown = fieldOf(req.body, "userIds");
    if (!isAccountIdList(userIds)) {
      const response = new ResponseModel(transactionId).withError(
        DomainErrorCodes.INVALID_INPUT,
        "userIds must be a list of account ids.",
      );
      res.status(mapDomainErrorToHttpStatus(response.errorCode)).json(response);
      return;
    }
    try {
      const response = await bugAssignmentUseCase.setAssignees(
        new RequestModel(
          transactionId,
          { bugId: req.params.id, userIds },
          actorOf(req),
        ),
      );
      const code = mapDomainErrorToHttpStatus(response.errorCode);
      res.status(code).json(response);
    } catch (error) {
      sendError(res, error, transactionId);
    }
  };

const queryBugRepos =
  (bugQueryUseCase: BugQueryUseCase): RequestHandler =>
  async (_req: Request, res: Response) => {
    const transactionId = "queryBugRepos";
    try {
      const request = new RequestModel<void>(transactionId);
      const response = await bugQueryUseCase.queryBugRepos(request);

      const code = mapDomainErrorToHttpStatus(response.errorCode);
      res.status(code).json(response);
    } catch (error) {
      sendError(res, error, transactionId);
    }
  };

const queryCategories =
  (bugQueryUseCase: BugQueryUseCase): RequestHandler =>
  async (_req: Request, res: Response) => {
    const transactionId = "queryCategories";
    try {
      const request = new RequestModel<void>(transactionId);
      const response = await bugQueryUseCase.queryCategories(request);

      const code = mapDomainErrorToHttpStatus(response.errorCode);
      res.status(code).json(response);
    } catch (error) {
      sendError(res, error, transactionId);
    }
  };

const createBug =
  (bugSubmissionUseCase: BugSubmissionUseCase): RequestHandler =>
  async (req: Request, res: Response) => {
    const transactionId = "createBug";
    const {
      title,
      description,
      priority,
      category,
      component,
      githubRepo,
      reporterEmail,
    } = checkedBody(bugCreateBody, req);
    // The reporter: the signed-in user, else the one a session token names
    const adminId = await sessionAccountIdOf(req, "POST /bugs");

    // Without any session (user or guest), a bug can be reported but no
    // file can be attached.
    if (req.file && !adminId) {
      res
        .status(HttpStatusCodes.UNAUTHORIZED)
        .json(
          new ResponseModel(transactionId).withError(
            DomainErrorCodes.UNAUTHORIZED_ACCESS,
            "Sign in, or continue as a guest, to attach a file.",
          ),
        );
      return;
    }

    try {
      const resolvedPriority: BugPriorityValue =
        priority && isBugPriority(priority) ? priority : "medium";

      const payload = {
        title: title || "",
        description: description || "",
        priority: resolvedPriority,
        category: category || "",
        component: component || undefined,
        githubRepo: githubRepo || undefined,
        createdById: adminId,
        reporterEmail: reporterEmail || undefined,
        file: toUploadedFile(req.file),
      };
      const request = new RequestModel<typeof payload>(transactionId, payload);
      const response = await bugSubmissionUseCase.createBug(request);

      const code = mapDomainErrorToHttpStatus(
        response.errorCode,
        HttpStatusCodes.CREATED,
      );
      res.status(code).json(response);
    } catch (error) {
      sendError(res, error, transactionId);
    }
  };

/** The lists of bugs, their assignment, and the report form. */
function addBugListRoutes(
  router: Router,
  dependencies: BugRouterDependencies,
): void {
  const {
    bugSubmissionUseCase,
    bugQueryUseCase,
    upload,
    authMiddleware,
    bugAssignmentUseCase,
  } = dependencies;
  // Get all bugs
  router.get(
    "/",
    authMiddleware,
    hasPermissions(["bugs::query"]),
    queryBugs(bugQueryUseCase),
  );

  // Get local bugs (Inbox)
  router.get(
    "/local",
    authMiddleware,
    hasPermissions(["bugs::query"]),
    queryLocalBugs(bugQueryUseCase),
  );

  // Administrators a bug can be assigned to
  router.get(
    "/assignable-users",
    authMiddleware,
    hasPermissions(["bugs::update"]),
    queryAssignableUsers(bugAssignmentUseCase),
  );

  // Replace the administrators assigned to a bug
  router.put(
    "/:id/assignees",
    authMiddleware,
    hasPermissions(["bugs::update"]),
    setBugAssignees(bugAssignmentUseCase),
  );

  // Get managed repositories
  router.get(
    "/repos",
    authMiddleware,
    hasPermissions(["bugs::query"]),
    queryBugRepos(bugQueryUseCase),
  );

  // Get allowed categories
  router.get("/categories", queryCategories(bugQueryUseCase));

  // Create a new bug
  router.post(
    "/",
    acceptSingleFile(upload, "createBug"),
    validBody(bugCreateBody, "createBug"),
    createBug(bugSubmissionUseCase),
  );
}

export function createBugRouter(dependencies: BugRouterDependencies): Router {
  const router = Router();
  addBugListRoutes(router, dependencies);
  addBugFollowUpRoutes(router, dependencies);
  return router;
}

export const BUG_V1_ROUTE = "/bugs";
