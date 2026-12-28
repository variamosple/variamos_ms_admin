import { hasPermissions } from "@variamosple/variamos-security";
import {
  type NextFunction,
  type Request,
  type Response,
  Router,
} from "express";
import {
  announcementOf,
  type ConfigurationAnnouncement,
  cancellationOf,
} from "#src/Domain/Configuration/Entity/AnnouncedConfigurationKeys.js";
import type { ConfigurationValue } from "#src/Domain/Configuration/Entity/Configuration.js";
import type {
  ScheduledChangeStatus,
  ScheduledConfigurationChange,
} from "#src/Domain/Configuration/Entity/ScheduledConfigurationChange.js";
import type { ScheduledConfigurationChangeUseCase } from "#src/Domain/Configuration/UseCase/ScheduledConfigurationChangeUseCase.js";
import { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import { scheduledChangeBody } from "./adminRequestBodies.js";
import { mapDomainErrorToHttpStatus } from "./errorMapper.js";
import { sendError } from "./errorResponse.js";
import { readBody } from "./requestBody.js";
import { type AccessGuard, withAccess } from "./requireAccess.js";
import { toId } from "./routeIds.js";

export const SCHEDULED_CHANGES_V1_ROUTE =
  "/v1/configurations/scheduled-changes";

interface ScheduledChangeResponseDto {
  id: number;
  key: string;
  previousValue: ConfigurationValue;
  newValue: ConfigurationValue;
  dueAt: string;
  status: ScheduledChangeStatus;
  reason: string | null;
  createdBy: string;
  updatedBy: string | null;
  createdAt: string;
  updatedAt: string;
  resolvedAt: string | null;
  /** What to tell users after this answer, for the interface to offer. */
  announcement?: ConfigurationAnnouncement;
}

const toResponse = (
  change: ScheduledConfigurationChange,
  announcement?: ConfigurationAnnouncement | null,
): ScheduledChangeResponseDto => ({
  id: change.id,
  key: change.key,
  previousValue: change.previousValue,
  newValue: change.newValue,
  dueAt: change.dueAt.toISOString(),
  status: change.status,
  reason: change.reason,
  createdBy: change.createdBy,
  updatedBy: change.updatedBy,
  createdAt: change.createdAt.toISOString(),
  updatedAt: change.updatedAt.toISOString(),
  resolvedAt: change.resolvedAt?.toISOString() ?? null,
  ...(announcement ? { announcement } : {}),
});

// The dated announcement of a planned change
const planned = (change: ScheduledConfigurationChange) =>
  toResponse(change, announcementOf(change.key, change.newValue, change.dueAt));

const operatorOf = (req: Request) => req.user?.id || "system";

const send = (
  res: Response,
  response: ResponseModel<ScheduledConfigurationChange>,
  toDto: (change: ScheduledConfigurationChange) => ScheduledChangeResponseDto,
) => {
  const answer = new ResponseModel<ScheduledChangeResponseDto>(
    response.transactionId,
    {
      errorCode: response.errorCode,
      message: response.message,
    },
  );
  if (response.data) answer.data = toDto(response.data);
  res.status(mapDomainErrorToHttpStatus(answer.errorCode)).json(answer);
};

const badId = (res: Response, transactionId: string) =>
  res
    .status(mapDomainErrorToHttpStatus(DomainErrorCodes.INVALID_INPUT))
    .json(
      new ResponseModel<never>(transactionId).withError(
        DomainErrorCodes.INVALID_INPUT,
        "The id of the planned change is invalid.",
      ),
    );

const guardPlannedId =
  (transactionId: string) =>
  (req: Request, res: Response, next: NextFunction) => {
    if (toId(req.params.id) === null) badId(res, transactionId);
    else next();
  };

const plannedChangeCheck = (req: Request<{ id: string }>) => {
  const changeId = toId(req.params.id);
  return changeId
    ? ({ kind: "change-scheduled-setting", changeId } as const)
    : null;
};

const scheduleChangeHandler =
  (useCase: ScheduledConfigurationChangeUseCase) =>
  async (req: Request, res: Response): Promise<(() => void) | undefined> => {
    const transactionId = "scheduleConfigurationChange";
    const body = readBody(scheduledChangeBody, req, res, transactionId);
    if (!body) return undefined;
    try {
      const response = await useCase.schedule(
        new RequestModel(transactionId, {
          key: body.key ?? "",
          value: body.value,
          dueAt: body.dueAt ?? "",
          operatorId: operatorOf(req),
        }),
      );
      return () => send(res, response, planned);
    } catch (error) {
      return () => sendError(res, error, transactionId);
    }
  };

const rescheduleChangeHandler =
  (useCase: ScheduledConfigurationChangeUseCase) =>
  async (
    req: Request<{ id: string }>,
    res: Response,
  ): Promise<(() => void) | undefined> => {
    const transactionId = "rescheduleConfigurationChange";
    const id = toId(req.params.id);
    if (id === null) {
      return () => badId(res, transactionId);
    }
    const body = readBody(scheduledChangeBody, req, res, transactionId);
    if (!body) return undefined;
    try {
      const response = await useCase.reschedule(
        new RequestModel(transactionId, {
          id,
          value: body.value,
          dueAt: body.dueAt ?? "",
          operatorId: operatorOf(req),
        }),
      );
      return () => send(res, response, planned);
    } catch (error) {
      return () => sendError(res, error, transactionId);
    }
  };

const cancelChangeHandler =
  (useCase: ScheduledConfigurationChangeUseCase) =>
  async (
    req: Request<{ id: string }>,
    res: Response,
  ): Promise<(() => void) | undefined> => {
    const transactionId = "cancelConfigurationChange";
    const id = toId(req.params.id);
    if (id === null) {
      return () => badId(res, transactionId);
    }
    try {
      const response = await useCase.cancel(
        new RequestModel(transactionId, {
          id,
          operatorId: operatorOf(req),
        }),
      );
      // The correction of an announcement users may have received
      return () =>
        send(res, response, (change) =>
          toResponse(change, cancellationOf(change.key, change.dueAt)),
        );
    } catch (error) {
      return () => sendError(res, error, transactionId);
    }
  };

/**
 * Changes of the settings users notice planned for a later date.
 * Planning is a change of the setting: same permission.
 */
export function createScheduledConfigurationChangeRouter(
  useCase: ScheduledConfigurationChangeUseCase,
  accessGuard: AccessGuard,
): Router {
  const router = Router();

  router.get(
    "/",
    hasPermissions(["configurations::query"]),
    async (_req: Request, res) => {
      const transactionId = "queryScheduledConfigurationChanges";
      try {
        const response = await useCase.list(transactionId);
        const answer = new ResponseModel<ScheduledChangeResponseDto[]>(
          transactionId,
        ).withResponse((response.data ?? []).map((c) => toResponse(c)));
        res.status(200).json(answer);
      } catch (error) {
        sendError(res, error, transactionId);
      }
    },
  );

  router.post(
    "/",
    hasPermissions(["configurations::update"]),
    withAccess(
      accessGuard,
      (req) => ({
        kind: "change-setting",
        key: String(req.body?.key ?? ""),
      }),
      scheduleChangeHandler(useCase),
    ),
  );

  router.put(
    "/:id",
    hasPermissions(["configurations::update"]),
    guardPlannedId("rescheduleConfigurationChange"),
    withAccess<{ id: string }>(
      accessGuard,
      plannedChangeCheck,
      rescheduleChangeHandler(useCase),
    ),
  );

  router.post(
    "/:id/cancel",
    hasPermissions(["configurations::update"]),
    guardPlannedId("cancelConfigurationChange"),
    withAccess<{ id: string }>(
      accessGuard,
      plannedChangeCheck,
      cancelChangeHandler(useCase),
    ),
  );

  return router;
}
