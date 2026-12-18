import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock } from "vitest-mock-extended";
import {
  backupProblemsOf,
  backupStatusOf,
} from "#src/Domain/Backup/Entity/BackupStatus.js";
import type { ILogger } from "#src/Domain/Core/Service/ILogger.js";
import { FileBackupStatusReader } from "./FileBackupStatusReader.js";

describe("backup status file (EV-86)", () => {
  let dir: string;
  const logger = mock<ILogger>();

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "backup-status-"));
    logger.warn.mockClear();
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const readerOf = (content?: string) => {
    const path = join(dir, "status.json");
    if (content !== undefined) writeFileSync(path, content);
    return new FileBackupStatusReader(path, logger);
  };

  it("reads the JSON written by the server", async () => {
    await expect(readerOf('{"file":"db.sql.gz"}').read()).resolves.toEqual({
      file: "db.sql.gz",
    });
  });

  describe("lines written by backup-status.sh of variamos_server", () => {
    const NOW = new Date("2026-12-19T03:00:00Z");
    const kindsAfterReading = async (line: string) => {
      const status = backupStatusOf(await readerOf(line).read());
      return {
        lastFailureAt: status?.lastFailureAt,
        kinds: backupProblemsOf(status, NOW).map((problem) => problem.kind),
      };
    };
    const fields =
      '"checkedAt":"2026-12-19T02:30:00Z","file":"db_backup_2026-12-18_02-00.sql.gz","createdAt":"2026-12-18T02:00:41Z","sizeBytes":72351744,"previousSizeBytes":72089600,"intact":true';
    const line = (lastFailureAt?: string) =>
      lastFailureAt === undefined
        ? `{${fields}}\n`
        : `{${fields},"lastFailureAt":${lastFailureAt}}\n`;

    it("reads the format from before EV-159, without lastFailureAt", async () => {
      await expect(kindsAfterReading(line())).resolves.toEqual({
        lastFailureAt: null,
        kinds: [],
      });
    });

    it("reads no recorded failure, or one before the last backup, as fine", async () => {
      await expect(kindsAfterReading(line("null"))).resolves.toEqual({
        lastFailureAt: null,
        kinds: [],
      });
      await expect(
        kindsAfterReading(line('"2026-12-17T02:00:09Z"')),
      ).resolves.toEqual({
        lastFailureAt: new Date("2026-12-17T02:00:09Z"),
        kinds: [],
      });
    });

    it("reads a failure after the last backup as a failed run", async () => {
      await expect(
        kindsAfterReading(line('"2026-12-19T02:00:09Z"')),
      ).resolves.toEqual({
        lastFailureAt: new Date("2026-12-19T02:00:09Z"),
        kinds: ["last-run-failed"],
      });
    });
  });

  it("reads a missing file as null, without a warning", async () => {
    await expect(readerOf().read()).resolves.toBeNull();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("reads a malformed or oversized file as null", async () => {
    await expect(readerOf("{not json").read()).resolves.toBeNull();
    expect(logger.warn).toHaveBeenCalledOnce();
    await expect(readerOf(`"${"x".repeat(5000)}"`).read()).resolves.toBeNull();
  });
});
