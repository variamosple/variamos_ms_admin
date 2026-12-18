import {
  type BackupStatus,
  backupProblemsOf,
  backupStatusOf,
} from "./BackupStatus.js";

const NOW = new Date("2026-11-15T03:00:00Z");
const MB = 1024 * 1024;

const healthy: BackupStatus = {
  checkedAt: new Date("2026-11-15T02:30:00Z"),
  file: "db_backup_2026-11-15.sql.gz",
  createdAt: new Date("2026-11-15T02:01:00Z"),
  sizeBytes: 69 * MB,
  previousSizeBytes: 68 * MB,
  intact: true,
  lastFailureAt: null,
};

const kindsOf = (status: BackupStatus | null) =>
  backupProblemsOf(status, NOW).map((problem) => problem.kind);

describe("backup status (EV-86)", () => {
  it("reads the status written by the server", () => {
    expect(
      backupStatusOf({
        checkedAt: "2026-11-15T02:30:00Z",
        file: "db_backup_2026-11-15.sql.gz",
        createdAt: "2026-11-15T02:01:00Z",
        sizeBytes: 69 * MB,
        previousSizeBytes: 68 * MB,
        intact: true,
        lastFailureAt: null,
      }),
    ).toEqual(healthy);
  });

  it("reads an empty file name as no backup, and odd fields as unknown", () => {
    expect(
      backupStatusOf({
        checkedAt: "2026-11-15T02:30:00Z",
        file: "",
        createdAt: "yesterday",
        sizeBytes: -1,
        intact: "yes",
      }),
    ).toEqual({
      checkedAt: new Date("2026-11-15T02:30:00Z"),
      file: null,
      createdAt: null,
      sizeBytes: null,
      previousSizeBytes: null,
      intact: false,
      lastFailureAt: null,
    });
  });

  it("refuses what is not a status", () => {
    expect(backupStatusOf(null)).toBeNull();
    expect(backupStatusOf("ok")).toBeNull();
    expect(backupStatusOf({ file: "x" })).toBeNull();
    expect(
      backupStatusOf({ checkedAt: "2026-11-15T02:30:00Z", file: 3 }),
    ).toBeNull();
  });

  it("finds nothing wrong with a recent, intact and full backup", () => {
    expect(kindsOf(healthy)).toEqual([]);
  });

  it("says when the status cannot be read or was not written for a day", () => {
    expect(kindsOf(null)).toEqual(["status-missing"]);
    expect(
      kindsOf({ ...healthy, checkedAt: new Date("2026-11-14T00:59:00Z") }),
    ).toEqual(["status-stale"]);
  });

  it("says when there is no backup at all", () => {
    expect(kindsOf({ ...healthy, file: null })).toEqual(["no-backup"]);
  });

  it("says when the last backup is older than 26 hours", () => {
    const [problem] = backupProblemsOf(
      { ...healthy, createdAt: new Date("2026-11-14T00:59:00Z") },
      NOW,
    );
    expect(problem).toEqual({
      kind: "stale",
      message:
        "The last backup dates from 2026-11-14 00:59 UTC: the nightly backup did not run or failed.",
    });
    expect(kindsOf({ ...healthy, createdAt: null })).toEqual(["stale"]);
  });

  it("says when the last backup is damaged, nearly empty or shrank by half", () => {
    expect(kindsOf({ ...healthy, intact: false })).toEqual(["corrupt"]);
    expect(kindsOf({ ...healthy, sizeBytes: 20 })).toEqual(["too-small"]);
    expect(kindsOf({ ...healthy, sizeBytes: 30 * MB })).toEqual(["shrunk"]);
    expect(
      kindsOf({ ...healthy, sizeBytes: 40 * MB, previousSizeBytes: null }),
    ).toEqual([]);
  });
});

describe("backup status bounds (TST-BACK-07)", () => {
  const HOUR = 60 * 60 * 1000;
  const ago = (ms: number) => new Date(NOW.getTime() - ms);

  it("reads a size of zero as a size, and a missing file as no backup", () => {
    expect(
      backupStatusOf({
        checkedAt: "2026-11-15T02:30:00Z",
        file: null,
        sizeBytes: 0,
        previousSizeBytes: 0,
      }),
    ).toMatchObject({ file: null, sizeBytes: 0, previousSizeBytes: 0 });
  });

  it("finds a backup of exactly 26 hours on time, and one older stale", () => {
    expect(kindsOf({ ...healthy, createdAt: ago(26 * HOUR) })).toEqual([]);
    expect(kindsOf({ ...healthy, createdAt: ago(26 * HOUR + 1) })).toEqual([
      "stale",
    ]);
  });

  it("finds a status of exactly 26 hours on time, and one older stale", () => {
    const status = { ...healthy, checkedAt: ago(26 * HOUR) };
    expect(kindsOf({ ...status, createdAt: ago(HOUR) })).toEqual([]);
    expect(kindsOf({ ...healthy, checkedAt: ago(26 * HOUR + 1) })).toEqual([
      "status-stale",
    ]);
  });

  it("accepts a backup of exactly 1 MB, not one byte less", () => {
    const status = { ...healthy, previousSizeBytes: null };
    expect(kindsOf({ ...status, sizeBytes: MB })).toEqual([]);
    expect(kindsOf({ ...status, sizeBytes: MB - 1 })).toEqual(["too-small"]);
  });

  it("accepts a backup of exactly half the one before, not less", () => {
    const status = { ...healthy, previousSizeBytes: 64 * MB };
    expect(kindsOf({ ...status, sizeBytes: 32 * MB })).toEqual([]);
    expect(
      backupProblemsOf({ ...status, sizeBytes: 32 * MB - 1 }, NOW),
    ).toEqual([
      {
        kind: "shrunk",
        message:
          "The last backup (32.0 MB) is less than half the one before (64.0 MB).",
      },
    ]);
  });
});

describe("last failed run of the backup (EV-159)", () => {
  const failedAt = (iso: string) => ({
    ...healthy,
    lastFailureAt: new Date(iso),
  });

  it("reads the status from before EV-159, without lastFailureAt", () => {
    expect(
      backupStatusOf({
        checkedAt: "2026-11-15T02:30:00Z",
        file: "db_backup_2026-11-15.sql.gz",
        createdAt: "2026-11-15T02:01:00Z",
        sizeBytes: 69 * MB,
        previousSizeBytes: 68 * MB,
        intact: true,
      }),
    ).toEqual(healthy);
  });

  it("reads the date of the last failed run, and an odd one as none", () => {
    expect(
      backupStatusOf({
        checkedAt: "2026-11-15T02:30:00Z",
        file: null,
        intact: false,
        lastFailureAt: "2026-11-15T02:00:07Z",
      }),
    ).toMatchObject({ lastFailureAt: new Date("2026-11-15T02:00:07Z") });
    expect(
      backupStatusOf({
        checkedAt: "2026-11-15T02:30:00Z",
        file: null,
        lastFailureAt: "never",
      }),
    ).toMatchObject({ lastFailureAt: null });
  });

  it("finds nothing wrong when a backup succeeded after the last failure", () => {
    expect(kindsOf(failedAt("2026-11-14T02:00:07Z"))).toEqual([]);
  });

  it("finds a backup made at the very time of the failure fine", () => {
    expect(kindsOf(failedAt("2026-11-15T02:01:00Z"))).toEqual([]);
  });

  it("says when the last run failed after the last backup", () => {
    const status = {
      ...healthy,
      createdAt: new Date("2026-11-14T02:01:00Z"),
      lastFailureAt: new Date("2026-11-15T02:00:07Z"),
    };
    expect(backupProblemsOf(status, NOW)).toEqual([
      {
        kind: "last-run-failed",
        message:
          "The last nightly run failed at 2026-11-15 02:00 UTC, after the last backup (2026-11-14 02:01 UTC): the backup kept is an older one.",
      },
    ]);
    expect(
      kindsOf({ ...status, lastFailureAt: new Date("2026-11-14T02:01:01Z") }),
    ).toEqual(["last-run-failed"]);
  });

  it("adds the failure to the other problems of the backup kept", () => {
    expect(
      kindsOf({
        ...failedAt("2026-11-15T02:00:07Z"),
        createdAt: new Date("2026-11-13T02:01:00Z"),
      }),
    ).toEqual(["stale", "last-run-failed"]);
  });

  it("leaves a failure without a known backup to the alerts already sent", () => {
    const failed = failedAt("2026-11-15T02:00:07Z");
    expect(kindsOf({ ...failed, createdAt: null })).toEqual(["stale"]);
    expect(kindsOf({ ...failed, file: null })).toEqual(["no-backup"]);
  });
});
