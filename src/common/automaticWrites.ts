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
 * and ADR-0153 for this service). `note`: what the decision rests on,
 * written in the journal at each start (ADM-N56).
 */
export type AutomaticWrites =
  | { allowed: true; note?: string; warning?: string }
  | {
      allowed: false;
      reason: string;
      /** What lets the service start or write, for the journal */
      remedy: string;
      refuseToStart: boolean;
    };

export interface DatabaseTarget {
  nodeEnv: string;
  host: string;
  /** The value of variamos.environment, null when the database has none */
  databaseEnvironment: string | null;
  /** The value of ALLOW_AUTOMATIC_WRITES_ON_REMOTE_DATABASE */
  allowRemote: string | undefined;
}

const PRODUCTION = NodeEnvs.Production.valueOf();

/**
 * Whether the service may write to its database without being asked:
 * migrations, encryption of the configurations, background jobs. A
 * workstation linked to the production database applied the migrations of
 * its branch and ran the purges, the GitHub sync and the alerts there.
 *
 * In production, the database must say what it is: without the setting,
 * the service does not start (ADR-0153). NODE_ENV=production alone no longer
 * lets a workstation write anywhere, and a production database recreated
 * without its setting is seen at once. The variable does not lift this: the
 * cure is to set the setting.
 *
 * On the production database outside production (NODE_ENV absent
 * included), the service does not start at all: its requests write too, on
 * a schema that may not be the one of its code (ADR-0143). A remote database
 * without the setting still starts, without the automatic writes (ADR-0036).
 */
export function decideAutomaticWrites(target: DatabaseTarget): AutomaticWrites {
  const environment = target.databaseEnvironment || null;
  if (target.nodeEnv === PRODUCTION) {
    if (environment === null) {
      return {
        allowed: false,
        reason: `NODE_ENV is production and the database does not say what it is (no ${DATABASE_ENVIRONMENT_SETTING})`,
        remedy: `Set it on the database: 'production' on the production one, another value (development, test) on any other`,
        refuseToStart: true,
      };
    }
    return {
      allowed: true,
      note: `the database says it is ${JSON.stringify(environment)} (${DATABASE_ENVIRONMENT_SETTING})`,
    };
  }
  if (environment === PRODUCTION) {
    return allowedByTheVariable(
      target,
      "the database says it is the production database and NODE_ENV is not production",
      `Set ${ALLOW_REMOTE_WRITES_VARIABLE}=true to start it anyway, writes included`,
      true,
    );
  }
  // A name without a dot stays local: Compose names its services so (db,
  // ev92-pg), and the production database is known by its setting whatever
  // its name. The name is written in the journal, so that an alias of
  // /etc/hosts to another machine shows (ADM-N56).
  if (isLocalDatabaseHost(target.host)) {
    return {
      allowed: true,
      note: `the database host ${JSON.stringify(target.host)} is taken for one of this machine or of the Compose project`,
    };
  }
  return allowedByTheVariable(
    target,
    "the database host is not on this machine",
    `Set ${ALLOW_REMOTE_WRITES_VARIABLE}=true to allow them`,
    false,
  );
}

// The variable lets a workstation write anyway, with a warning
function allowedByTheVariable(
  target: DatabaseTarget,
  reason: string,
  remedy: string,
  refuseToStart: boolean,
): AutomaticWrites {
  if (target.allowRemote === "true") {
    return {
      allowed: true,
      warning: `${reason}, and ${ALLOW_REMOTE_WRITES_VARIABLE} lets this service migrate and run its jobs on it`,
    };
  }
  return { allowed: false, reason, remedy, refuseToStart };
}
