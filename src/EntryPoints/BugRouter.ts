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
import { isBugStatus } from "#src/Domain/Bug/Entity/BugStatus.js";
import type { BugAssignmentUseCase } from "#src/Domain/Bug/UseCase/BugAssignmentUseCase.js";
import type { BugQueryUseCase } from "#src/Domain/Bug/UseCase/BugQueryUseCase.js";
import type { BugSubmissionUseCase } from "#src/Domain/Bug/UseCase/BugSubmissionUseCase.js";
import { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import { actorOf } from "./actor.js";
import { bugAssigneesBody, bugCreateBody } from "./adminRequestBodies.js";
import { addBugFollowUpRoutes } from "./BugFollowUpRoutes.js";
import {
  acceptFileWithSession,
  type BugRouterDependencies,
  toUploadedFile,
} from "./bugRouteSupport.js";
import { mapDomainErrorToHttpStatus } from "./errorMapper.js";
import { sendError } from "./errorResponse.js";
import { pageOf, sendInvalidPage, sendInvalidQuery } from "./pagination.js";
import { queryText } from "./queryText.js";
import { checkedBody, readBody, validBody } from "./requestBody.js";
import { routeIdOf, toUuid } from "./routeIds.js";
import { sessionAccountIdOf } from "./sessionAccount.js";

/** A list of account ids, each a non-empty string. */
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

/**
 * The status and priority a bug list filters on: a value outside the lists
 * is refused rather than sent to the database (INF-07). Null when one is not
 * valid.
 */
function filterValuesOf(
  query: Request["query"],
): { status?: string; priority?: string } | null {
  const status = queryText(query.status);
  const priority = queryText(query.priority);
  if (status !== undefined && !isBugStatus(status)) return null;
  if (priority !== undefined && !isBugPriority(priority)) return null;
  return { status, priority };
}

const INVALID_FILTER =
  "status and priority are values of their lists (see the bug statuses and priorities).";

const queryBugs =
  (bugQueryUseCase: BugQueryUseCase): RequestHandler =>
  async (req: Request, res: Response) => {
    const transactionId = "queryBugs";
    const page = pageOf(req.query, DEFAULT_PAGE_SIZE);
    if (!page) {
      sendInvalidPage(res, transactionId);
      return;
    }
    const values = filterValuesOf(req.query);
    if (!values) {
      sendInvalidQuery(res, transactionId, INVALID_FILTER);
      return;
    }
    const { repo, search, assignee, component } = req.query;
    try {
      const filter = new BugFilter({
        repo: queryText(repo),
        status: values.status,
        priority: values.priority,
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
    const page = pageOf(req.query, DEFAULT_PAGE_SIZE);
    if (!page) {
      sendInvalidPage(res, transactionId);
      return;
    }
    const values = filterValuesOf(req.query);
    if (!values) {
      sendInvalidQuery(res, transactionId, INVALID_FILTER);
      return;
    }
    const { repo, search, component } = req.query;
    try {
      const filter = new BugFilter({
        repo: queryText(repo),
        status: values.status,
        priority: values.priority,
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
    const body = readBody(bugAssigneesBody, req, res, transactionId);
    if (body === undefined) return;
    const { userIds } = body;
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
    // The reporter: the signed-in user, else the one a session token names,
    // read before the file (acceptFileWithSession), which it alone may send
    const adminId: string | undefined = res.locals.sessionAccountId;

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
    routeIdOf(toUuid, "bugId", "setBugAssignees"),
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
    acceptFileWithSession(upload, "createBug", (req) =>
      sessionAccountIdOf(req, "POST /bugs"),
    ),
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
