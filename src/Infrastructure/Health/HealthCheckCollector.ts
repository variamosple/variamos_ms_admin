import axios from "axios";
import { describeError } from "#src/common/describeError.js";
import logger from "#src/common/logger.js";
import { getRequestId, requestIdHeaders } from "#src/common/requestContext.js";
import { errorMessage } from "#src/Domain/Core/Error/errorMessage.js";
import type { MicroServiceHealthInfo } from "#src/Domain/MicroService/Entity/MicroServiceHealth.js";
import type { ServiceDefinition } from "#src/Domain/MicroService/Entity/ServiceDefinition.js";
import type { IHealthLogArchive } from "#src/Domain/MicroService/Repository/IHealthLogArchive.js";
import type { IMicroServiceRepository } from "#src/Domain/MicroService/Repository/IMicroServiceRepository.js";
import { healthCheckLookup } from "./healthCheckLookup.js";

const DAY_MS = 24 * 60 * 60 * 1000;

// Services checked at the same time: one mute service then costs one timeout
// for the whole cycle, not one per service, without flooding the network.
const HEALTH_CHECK_CONCURRENCY = 4;

// A service that answers slower than this is DEGRADED, not UP (EV-86 lot 2);
// one that does not answer within the 5 s timeout is DOWN
export const DEGRADED_LATENCY_MS = 2000;

// Cap response size from health probes to prevent memory exhaustion.
const MAX_HEALTH_RESPONSE_BYTES = 65_536;
const MAX_ERROR_MESSAGE_LENGTH = 500;

const unwrapCauses = (failure: unknown): unknown[] =>
  failure instanceof AggregateError && failure.errors.length > 0
    ? failure.errors
    : [failure];

const summarizeCauses = (causes: readonly unknown[]): string => {
  const unique = Array.from(
    new Set(causes.map((cause) => errorMessage(cause))),
  );
  return unique.join("; ").slice(0, MAX_ERROR_MESSAGE_LENGTH);
};

const describeCausesForLog = (causes: readonly unknown[]): string =>
  causes.map((cause) => describeError(cause)).join(" | ");

/** Compose names use hyphens where service names use underscores. */
const comparableName = (name: string) =>
  name.trim().toLowerCase().replaceAll("-", "_");

/**
 * Whether a health answer comes from the service checked. An answer without
 * a name is taken: not every service gives one.
 */
export function answersAs(announced: unknown, expected: string): boolean {
  return (
    typeof announced !== "string" ||
    comparableName(announced) === comparableName(expected)
  );
}

/** An answer from another service: a wrong port, or an address reused. */
class OtherServiceAnswer extends Error {}

/**
 * The address without its final slashes. Read from the end: the former
 * expression /\/+$/ took a time quadratic in the number of slashes.
 */
export function withoutTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url[end - 1] === "/") end--;
  return url.slice(0, end);
}

/**
 * The addresses a health check tries, once each, for both the Docker
 * network and a local run.
 */
const candidateUrlsOf = (service: ServiceDefinition): string[] => {
  const path = service.healthPath || "/health";
  const port = service.defaultPort;
  // 1. The admin checks itself on the loopback
  if (service.name === "variamos_ms_admin") {
    return [
      `http://127.0.0.1:${port}${path}`,
      `http://localhost:${port}${path}`,
    ];
  }
  // 2. Container IPs from the Docker API: no DNS lookup involved
  const urls = (service.containerIps ?? []).map(
    (ip) => `http://${ip}:${port}${path}`,
  );
  // 3. Compose service alias on the Docker network
  const containerPattern =
    service.containerNamePattern || service.name.replace(/_/g, "-");
  if (containerPattern) {
    urls.push(`http://${containerPattern}:${port}${path}`);
  }
  // 4. Host mapped URL if available
  const target = service.targetUrl;
  if (
    target &&
    !target.includes("localhost") &&
    !target.includes("127.0.0.1")
  ) {
    urls.push(`${withoutTrailingSlashes(target)}${path}`);
  }
  return Array.from(new Set(urls));
};

/**
 * Runs `task` on every item with at most `limit` tasks at the same time and
 * returns the outcomes in the order of the items. A failure does not stop
 * the other tasks.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  task: (item: T) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
  const outcomes: PromiseSettledResult<R>[] = new Array(items.length);
  // One iterator shared by the workers: each takes the next item
  const queue = items.entries();
  const worker = async () => {
    for (const [index, item] of queue) {
      try {
        outcomes[index] = { status: "fulfilled", value: await task(item) };
      } catch (reason) {
        outcomes[index] = { status: "rejected", reason };
      }
    }
  };
  const workers = Math.max(1, Math.min(limit, items.length));
  await Promise.all(Array.from({ length: workers }, worker));
  return outcomes;
}

/** Told of every recorded health check, such as the service alerts. */
export type HealthCheckListener = (
  check: MicroServiceHealthInfo,
) => Promise<void>;

/**
 * Checks the health of the services and keeps their history. Its runs are
 * background tasks of the registry (ADM-N51): the checks at the interval of
 * the configuration screen, the aggregation of the history once a day.
 */
export class HealthCheckCollector {
  private readonly checkListeners: HealthCheckListener[] = [];
  /**
   * The runs go one after the other (INF-13, MET-26): a run that comes while
   * another is under way waits for it instead of returning nothing. The
   * scheduled cycle is never skipped, and "check now" always checks.
   */
  private queue: Promise<unknown> = Promise.resolve();
  /** The checks asked from the page and not finished, per service ("*": all). */
  private readonly pendingManual = new Map<
    string,
    Promise<MicroServiceHealthInfo[]>
  >();
  /** Last observed status per service to log transitions into DOWN once. */
  private readonly lastStatus = new Map<string, "UP" | "DEGRADED" | "DOWN">();

  public constructor(
    private readonly microServiceRepository: Pick<
      IMicroServiceRepository,
      "discoverServiceDefinitions" | "recordHealthCheck"
    >,
    private readonly healthLogs: IHealthLogArchive,
    private readonly concurrency: number = HEALTH_CHECK_CONCURRENCY,
  ) {}

  /** Called after each recorded check; a listener that fails is logged. */
  public addCheckListener(listener: HealthCheckListener): void {
    this.checkListeners.push(listener);
  }

  /**
   * Tiered retention:
   * 1. Saves one row of daily statistics per service in
   *    microservice_daily_stats for each complete day (UTC) not saved yet.
   * 2. Purges raw health logs older than `retentionDays` days.
   * Only days that start after the purge limit are aggregated: earlier
   * purges may have removed part of an older day. A failure is thrown, so
   * that the background task counts it.
   */
  public async runDailyAggregationAndPurge(
    retentionDays = 30,
    now = new Date(),
  ): Promise<{
    aggregatedDays: number;
    purgedLogs: number;
  }> {
    logger.info(
      "Running daily microservice health logs aggregation and purge...",
    );

    const cutoffDate = new Date(now.getTime() - retentionDays * DAY_MS);
    const firstCompleteDay = new Date(
      Date.UTC(
        cutoffDate.getUTCFullYear(),
        cutoffDate.getUTCMonth(),
        cutoffDate.getUTCDate() + 1,
      ),
    );
    const today = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
    );

    const aggregatedDays = await this.healthLogs.aggregateDays(
      firstCompleteDay,
      today,
    );
    const purgedLogs = await this.healthLogs.purgeChecksBefore(cutoffDate);

    logger.info(
      `Daily health aggregation complete: ${aggregatedDays} daily stats saved, ${purgedLogs} raw logs purged (> ${retentionDays} days).`,
    );
    return { aggregatedDays, purgedLogs };
  }

  /**
   * One check of every service, run by the background task. A failure of
   * the whole cycle (the services cannot be listed) is thrown, so that the
   * task counts it; a service that does not answer is a check, not a failure.
   */
  public async collectAll(): Promise<void> {
    await this.enqueue(() => this.collect(undefined, true));
  }

  /**
   * A check asked from the monitoring page; never throws. Its results are
   * recorded but not told to the listeners: repeated clicks on a service
   * that does not answer must not count as failed intervals and send the
   * outage alert (MET-26). The same check asked again while it is pending
   * shares its run.
   */
  public triggerHealthChecks(
    serviceName?: string,
  ): Promise<MicroServiceHealthInfo[]> {
    const key = serviceName?.toLowerCase() ?? "*";
    const pending = this.pendingManual.get(key);
    if (pending !== undefined) return pending;
    const run = this.enqueue(() => this.collect(serviceName, false))
      .catch((err: unknown) => {
        logger.err(
          `Error during health check collection: ${errorMessage(err)}`,
        );
        return [];
      })
      .finally(() => this.pendingManual.delete(key));
    this.pendingManual.set(key, run);
    return run;
  }

  // Runs after the run under way, whether it succeeded or failed
  private enqueue<T>(run: () => Promise<T>): Promise<T> {
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async collect(
    serviceName: string | undefined,
    notify: boolean,
  ): Promise<MicroServiceHealthInfo[]> {
    const results: MicroServiceHealthInfo[] = [];
    // Dynamic service discovery from repository
    const services =
      await this.microServiceRepository.discoverServiceDefinitions();

    const targetServices = serviceName
      ? services.filter(
          (s) =>
            s.name.toLowerCase() === serviceName.toLowerCase() ||
            s.displayName.toLowerCase() === serviceName.toLowerCase(),
        )
      : services;

    const outcomes = await mapWithConcurrency(
      targetServices,
      this.concurrency,
      (service) => this.checkService(service, notify),
    );
    for (const [index, outcome] of outcomes.entries()) {
      if (outcome.status === "fulfilled") {
        results.push(outcome.value);
      } else {
        logger.err(
          `Health check failed for ${targetServices[index]?.name}: ${errorMessage(outcome.reason)}`,
        );
      }
    }

    return results;
  }

  /** Checks one service and records it; `notify` tells the listeners. */
  public async checkService(
    service: ServiceDefinition,
    notify = true,
  ): Promise<MicroServiceHealthInfo> {
    const startTime = Date.now();
    let status: "UP" | "DEGRADED" | "DOWN" = "DOWN";
    let responseTimeMs = 0;
    let downReason: string | undefined;

    const uniqueUrls = candidateUrlsOf(service);

    // Aborts the requests still running once one candidate URL has answered
    const pendingRequests = new AbortController();
    try {
      const successfulResult = await Promise.any(
        uniqueUrls.map(async (url) => {
          const reqStart = Date.now();
          const correlationHeaders = getRequestId()
            ? { headers: requestIdHeaders() }
            : {};
          const response = await axios.get(url, {
            timeout: 5000,
            maxRedirects: 0,
            maxContentLength: MAX_HEALTH_RESPONSE_BYTES,
            maxBodyLength: MAX_HEALTH_RESPONSE_BYTES,
            validateStatus: () => true,
            signal: pendingRequests.signal,
            ...correlationHeaders,
            // A name that does not resolve holds no thread of the libuv pool
            // that the rest of the admin needs (healthCheckLookup)
            lookup: healthCheckLookup,
          });

          // A service that declares itself DEGRADED often answers 503 with
          // it (semantic_translator does): it answered, so it is not DOWN.
          // Redirects (3xx) are never accepted as degraded or healthy.
          const isDegradedReply =
            response.status === 503 && response.data?.status === "DEGRADED";
          if (
            !(response.status >= 200 && response.status < 300) &&
            !isDegradedReply
          ) {
            throw new Error(`HTTP status ${response.status}`);
          }
          const announced: unknown = response.data?.serviceName;
          if (!answersAs(announced, service.name)) {
            throw new OtherServiceAnswer(String(announced).slice(0, 100));
          }
          return { response, latency: Date.now() - reqStart };
        }),
      );

      status =
        successfulResult.response.data?.status === "DEGRADED" ||
        successfulResult.latency > DEGRADED_LATENCY_MS
          ? "DEGRADED"
          : "UP";
      responseTimeMs = successfulResult.latency;
    } catch (failure) {
      // All candidate URLs failed
      status = "DOWN";
      responseTimeMs = Date.now() - startTime;
      const causes = unwrapCauses(failure);
      const other = causes.find((error) => error instanceof OtherServiceAnswer);
      downReason = other
        ? `Answered as another service: ${other.message}`
        : summarizeCauses(causes);
      if (this.lastStatus.get(service.name) !== "DOWN") {
        logger.warn(
          `[HEALTH] Service ${service.name} is DOWN: ${describeCausesForLog(causes)}`,
        );
      }
    } finally {
      pendingRequests.abort();
    }

    this.lastStatus.set(service.name, status);

    const healthInfo: MicroServiceHealthInfo = {
      serviceName: service.name,
      status,
      responseTimeMs,
      checkedAt: new Date(),
      errorMessage: downReason,
    };

    await this.microServiceRepository.recordHealthCheck(healthInfo);
    if (!notify) return healthInfo;
    for (const listener of this.checkListeners) {
      try {
        await listener(healthInfo);
      } catch (error) {
        logger.err(
          `Health check listener failed for ${service.name}: ${errorMessage(error)}`,
        );
      }
    }
    return healthInfo;
  }
}
