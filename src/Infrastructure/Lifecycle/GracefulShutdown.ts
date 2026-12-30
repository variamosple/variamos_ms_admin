import type { Server } from "node:http";
import type { WebSocketServer } from "ws";
import logger from "#src/common/logger.js";
import { errorMessage } from "#src/Domain/Core/Error/errorMessage.js";

/**
 * Time left to the requests under way. Docker sends SIGKILL 10 s after
 * SIGTERM: the rest is for the database.
 */
const SHUTDOWN_GRACE_MS = 8000;

/** What the service closes when it is asked to stop (ADM-N21). */
export interface ShutdownParts {
  server: Pick<
    Server,
    "close" | "closeIdleConnections" | "closeAllConnections"
  >;
  /** The long-lived connections, closed first: they hold the server. */
  closeSockets: () => void;
  /** The background tasks, the health checks and the resource sampling. */
  stopJobs: () => void;
  /** Waits for in-flight background jobs to finish before closing the DB. */
  drainJobs?: () => Promise<void>;
  closeDatabase: () => Promise<void>;
  graceMs?: number;
}

/** Tells the browsers of the container logs that the server is going. */
export function closeWebSockets(
  sockets: Pick<WebSocketServer, "clients" | "close">,
): void {
  for (const client of sockets.clients) {
    client.close(1001, "Server shutting down");
  }
  sockets.close();
}

const waitMs = (ms: number) =>
  new Promise<"late">((resolve) => {
    setTimeout(() => resolve("late"), ms).unref();
  });

/**
 * Stops the jobs, lets the requests under way finish within the grace time,
 * then closes the database. A request still open after it is cut.
 */
export async function shutDown(
  parts: ShutdownParts,
  reason: string,
): Promise<void> {
  const graceMs = parts.graceMs ?? SHUTDOWN_GRACE_MS;
  logger.info(`Shutting down (${reason})`);
  parts.stopJobs();
  parts.closeSockets();

  // No new connection; the idle ones go now, the busy ones when they answer
  const closed = new Promise<"closed">((resolve) => {
    parts.server.close(() => resolve("closed"));
  });
  parts.server.closeIdleConnections();

  const drained = parts.drainJobs
    ? parts.drainJobs().catch((error: unknown) => {
        logger.err(
          `Background jobs did not drain cleanly: ${errorMessage(error)}`,
        );
      })
    : Promise.resolve();

  const deadline = waitMs(graceMs);
  if ((await Promise.race([closed, deadline])) === "late") {
    logger.warn(`Requests still open after ${graceMs} ms: cut`);
    parts.server.closeAllConnections();
  }
  if (
    (await Promise.race([drained.then(() => "drained" as const), deadline])) ===
    "late"
  ) {
    logger.warn(
      `Background jobs still running after ${graceMs} ms: continuing shutdown`,
    );
  }

  try {
    await parts.closeDatabase();
  } catch (error) {
    logger.err(`Database not closed: ${errorMessage(error)}`);
  }
  logger.info("Shut down");
}

interface SignalSource {
  on(signal: NodeJS.Signals, listener: (signal: NodeJS.Signals) => void): void;
}

/**
 * Shuts down on SIGTERM (docker stop) or SIGINT (Ctrl+C), then exits. A
 * second signal exits at once.
 */
export function onShutdownSignals(
  parts: ShutdownParts,
  {
    exit,
    signals = process,
  }: {
    /** process.exit, given by the entry point of the service. */
    exit: (code: number) => void;
    signals?: SignalSource;
  },
): void {
  let stopping = false;
  const onSignal = (signal: NodeJS.Signals) => {
    if (stopping) {
      logger.warn(`${signal} again: exiting at once`);
      exit(1);
      return;
    }
    stopping = true;
    void shutDown(parts, signal).then(
      () => exit(0),
      (error: unknown) => {
        logger.err(`Shutdown failed: ${errorMessage(error)}`);
        exit(1);
      },
    );
  };
  signals.on("SIGTERM", onSignal);
  signals.on("SIGINT", onSignal);
}

interface RemovableSignalSource extends SignalSource {
  off(signal: NodeJS.Signals, listener: (signal: NodeJS.Signals) => void): void;
}

/** The signals held while the service starts. */
export interface StartGuard {
  /** Exits cleanly when a signal came during the steps done so far. */
  stopIfAsked(closeDatabase: () => Promise<void>): Promise<void>;
  /** Gives the signals back, before onShutdownSignals takes them. */
  release(): void;
}

/**
 * Holds SIGTERM and SIGINT while the service starts: the keys, the wait for
 * the database, the migrations (EV-148, INF-11). Without it, docker stop
 * killed the process in the middle of a migration. The step under way ends,
 * then stopIfAsked exits; a second signal exits at once.
 */
export function holdSignalsDuringStart({
  exit,
  signals = process,
}: {
  exit: (code: number) => void;
  signals?: RemovableSignalSource;
}): StartGuard {
  let asked: NodeJS.Signals | null = null;
  const onSignal = (signal: NodeJS.Signals) => {
    if (asked) {
      logger.warn(`${signal} again: exiting at once`);
      exit(1);
      return;
    }
    asked = signal;
    logger.warn(
      `${signal} while starting: stopping once the current step ends`,
    );
  };
  signals.on("SIGTERM", onSignal);
  signals.on("SIGINT", onSignal);
  return {
    stopIfAsked: async (closeDatabase) => {
      if (!asked) return;
      try {
        await closeDatabase();
      } catch (error) {
        logger.err(`Database not closed: ${errorMessage(error)}`);
      }
      logger.info(`Stopped while starting (${asked})`);
      exit(0);
    },
    release: () => {
      signals.off("SIGTERM", onSignal);
      signals.off("SIGINT", onSignal);
    },
  };
}
