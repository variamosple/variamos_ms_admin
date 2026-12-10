import { isIP } from "node:net";
import { NodeEnvs } from "#src/common/misc.js";

/**
 * The setting the production database carries, set once by its owner:
 * ALTER DATABASE "VariamosDB" SET variamos.environment = 'production'
 * Every connection reads it, through an SSH tunnel as well (ADM-N32).
 */
export const DATABASE_ENVIRONMENT_SETTING = "variamos.environment";

/** Lets a workstation migrate and run the jobs on a remote database. */
export const ALLOW_REMOTE_WRITES_VARIABLE =
  "ALLOW_AUTOMATIC_WRITES_ON_REMOTE_DATABASE";

// The machine that runs the container, as Docker and Podman name it: the
// test compose files reach the database of the workstation this way
const CONTAINER_HOST_NAMES = new Set([
  "host.docker.internal",
  "gateway.docker.internal",
  "host.containers.internal",
]);

/**
 * A database on this machine or in the same Compose project: a loopback
 * address, localhost, the host of the container, or a service name without
 * a dot (db, postgres).
 * An address or a domain name is remote. A tunnel to a remote database
 * looks local: the setting of the database covers that case.
 */
export function isLocalDatabaseHost(host: string): boolean {
  const name = host
    .trim()
    .toLowerCase()
    .replace(/^\[(.*)\]$/, "$1");
  if (
    name === "" ||
    name === "localhost" ||
    name.endsWith(".localhost") ||
    CONTAINER_HOST_NAMES.has(name)
  ) {
    return true;
  }
  const family = isIP(name);
  if (family === 4) return name.startsWith("127.");
  if (family === 6) return name === "::1";
  return !name.includes(".");
}

/**
 * `refuseToStart`: the service does not start at all, rather than starting
 * without its automatic writes (ADR-0138 for the notifications, ADR-0143
 * for this service).
 */
export type AutomaticWrites =
  | { allowed: true; warning?: string }
  | { allowed: false; reason: string; refuseToStart: boolean };

export interface DatabaseTarget {
  nodeEnv: string;
  host: string;
  /** The value of variamos.environment, null when the database has none */
  databaseEnvironment: string | null;
  /** The value of ALLOW_AUTOMATIC_WRITES_ON_REMOTE_DATABASE */
  allowRemote: string | undefined;
}

/**
 * Whether the service may write to its database without being asked:
 * migrations, encryption of the configurations, background jobs. A
 * workstation linked to the production database applied the migrations of
 * its branch and ran the purges, the GitHub sync and the alerts there.
 *
 * On the production database outside production (NODE_ENV absent
 * included), the service does not start at all: its requests write too, on
 * a schema that may not be the one of its code (ADR-0143). A remote database
 * without the setting still starts, without the automatic writes (ADR-0036).
 */
export function decideAutomaticWrites(target: DatabaseTarget): AutomaticWrites {
  if (target.nodeEnv === NodeEnvs.Production.valueOf()) {
    return { allowed: true };
  }
  const production =
    target.databaseEnvironment === NodeEnvs.Production.valueOf();
  const remote = production
    ? "the database says it is the production database"
    : describeRemoteHost(target.host);
  if (remote === null) {
    return { allowed: true };
  }
  if (target.allowRemote === "true") {
    return {
      allowed: true,
      warning: `${remote}, and ${ALLOW_REMOTE_WRITES_VARIABLE} lets this service migrate and run its jobs on it`,
    };
  }
  return { allowed: false, reason: remote, refuseToStart: production };
}

function describeRemoteHost(host: string): string | null {
  return isLocalDatabaseHost(host)
    ? null
    : "the database host is not on this machine";
}
