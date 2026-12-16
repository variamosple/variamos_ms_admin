import { describe, expect, it } from "vitest";
import {
  type DatabaseTarget,
  decideAutomaticWrites,
  isLocalDatabaseHost,
} from "./automaticWrites.js";

describe("isLocalDatabaseHost", () => {
  it.each([
    "localhost",
    "LOCALHOST",
    "db.localhost",
    "127.0.0.1",
    "127.1.2.3",
    "::1",
    "[::1]",
    "db",
    "postgres",
    "database",
    "host.docker.internal",
    "HOST.DOCKER.INTERNAL",
    "host.containers.internal",
    "",
  ])(
    "takes %s for a database of this machine or of the Compose project",
    (host) => {
      expect(isLocalDatabaseHost(host)).toBe(true);
    },
  );

  it.each([
    "10.0.0.5",
    "192.168.1.20",
    "203.0.113.7",
    "2001:db8::1",
    "db.example.org",
    "my-db.rds.amazonaws.com",
    "ip-10-0-0-5.ec2.internal",
    "db.docker.internal.example.org",
  ])("takes %s for a remote database", (host) => {
    expect(isLocalDatabaseHost(host)).toBe(false);
  });
});

describe("decideAutomaticWrites", () => {
  const workstation: DatabaseTarget = {
    nodeEnv: "development",
    host: "localhost",
    databaseEnvironment: null,
    allowRemote: undefined,
  };

  it("lets a workstation write to its own database, and names its host", () => {
    expect(decideAutomaticWrites(workstation)).toEqual({
      allowed: true,
      note: 'the database host "localhost" is taken for one of this machine or of the Compose project',
    });
  });

  it("takes a name without a dot for a Compose service, and names it", () => {
    expect(decideAutomaticWrites({ ...workstation, host: "ev92-pg" })).toEqual({
      allowed: true,
      note: 'the database host "ev92-pg" is taken for one of this machine or of the Compose project',
    });
  });

  it("refuses the production database reached through a tunnel", () => {
    expect(
      decideAutomaticWrites({
        ...workstation,
        databaseEnvironment: "production",
      }),
    ).toEqual({
      allowed: false,
      reason:
        "the database says it is the production database and NODE_ENV is not production",
      remedy:
        "Set ALLOW_AUTOMATIC_WRITES_ON_REMOTE_DATABASE=true to start it anyway, writes included",
      refuseToStart: true,
    });
  });

  it("refuses a database on another machine", () => {
    expect(
      decideAutomaticWrites({ ...workstation, host: "db.example.org" }),
    ).toEqual({
      allowed: false,
      reason: "the database host is not on this machine",
      remedy:
        "Set ALLOW_AUTOMATIC_WRITES_ON_REMOTE_DATABASE=true to allow them",
      refuseToStart: false,
    });
  });

  it.each(["test", "", "development"])(
    "refuses to start on the production database when NODE_ENV is %j",
    (nodeEnv) => {
      expect(
        decideAutomaticWrites({
          ...workstation,
          nodeEnv,
          databaseEnvironment: "production",
        }),
      ).toMatchObject({ allowed: false, refuseToStart: true });
    },
  );

  it("refuses to start on the production database on another machine too", () => {
    expect(
      decideAutomaticWrites({
        ...workstation,
        host: "db.example.org",
        databaseEnvironment: "production",
      }),
    ).toMatchObject({ allowed: false, refuseToStart: true });
  });

  it.each(["false", "1", "yes", ""])(
    "keeps refusing when the variable is %j instead of true",
    (allowRemote) => {
      expect(
        decideAutomaticWrites({
          ...workstation,
          host: "db.example.org",
          allowRemote,
        }).allowed,
      ).toBe(false);
    },
  );

  it("lets the explicit variable allow it, with a warning", () => {
    const decision = decideAutomaticWrites({
      ...workstation,
      databaseEnvironment: "production",
      allowRemote: "true",
    });
    expect(decision).toMatchObject({ allowed: true });
    expect(decision).toHaveProperty(
      "warning",
      expect.stringContaining("ALLOW_AUTOMATIC_WRITES_ON_REMOTE_DATABASE"),
    );
  });

  it("lets production write to the database that says it is production", () => {
    expect(
      decideAutomaticWrites({
        nodeEnv: "production",
        host: "db.example.org",
        databaseEnvironment: "production",
        allowRemote: undefined,
      }),
    ).toEqual({
      allowed: true,
      note: 'the database says it is "production" (variamos.environment)',
    });
  });

  it.each(["development", "test"])(
    "lets NODE_ENV=production write to a database that says it is %s",
    (databaseEnvironment) => {
      expect(
        decideAutomaticWrites({
          ...workstation,
          nodeEnv: "production",
          host: "db",
          databaseEnvironment,
        }),
      ).toEqual({
        allowed: true,
        note: `the database says it is "${databaseEnvironment}" (variamos.environment)`,
      });
    },
  );

  it.each([null, ""])(
    "refuses to start in production on a database that says nothing (%j)",
    (databaseEnvironment) => {
      expect(
        decideAutomaticWrites({
          nodeEnv: "production",
          host: "db",
          databaseEnvironment,
          allowRemote: undefined,
        }),
      ).toEqual({
        allowed: false,
        reason:
          "NODE_ENV is production and the database does not say what it is (no variamos.environment)",
        remedy:
          "Set it on the database: 'production' on the production one, another value (development, test) on any other",
        refuseToStart: true,
      });
    },
  );

  it.each(["localhost", "db.example.org"])(
    "keeps refusing in production without the setting, the variable set, on %s",
    (host) => {
      expect(
        decideAutomaticWrites({
          nodeEnv: "production",
          host,
          databaseEnvironment: null,
          allowRemote: "true",
        }),
      ).toMatchObject({ allowed: false, refuseToStart: true });
    },
  );

  it("lets a local database marked for another environment be written", () => {
    expect(
      decideAutomaticWrites({ ...workstation, databaseEnvironment: "kit" }),
    ).toMatchObject({ allowed: true });
  });

  it("lets the variable allow a remote database, with a warning", () => {
    expect(
      decideAutomaticWrites({
        ...workstation,
        host: "db.example.org",
        allowRemote: "true",
      }),
    ).toEqual({
      allowed: true,
      warning:
        "the database host is not on this machine, and ALLOW_AUTOMATIC_WRITES_ON_REMOTE_DATABASE lets this service migrate and run its jobs on it",
    });
  });
});
