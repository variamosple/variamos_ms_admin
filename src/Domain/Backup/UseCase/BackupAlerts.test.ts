import { mock } from "vitest-mock-extended";
import type { ILogger } from "#src/Domain/Core/Service/ILogger.js";
import type { IServiceAlertPolicyProvider } from "#src/Domain/MicroService/Service/ServiceAlertPolicyService.js";
import type { IServiceAlertNotifier } from "#src/Domain/MicroService/UseCase/ServiceAlerts.js";
import { BackupAlerts, type IBackupStatusReader } from "./BackupAlerts.js";

const NOW = new Date("2026-11-15T03:00:00Z");

const statusFile = (overrides: Record<string, unknown> = {}) => ({
  checkedAt: "2026-11-15T02:30:00Z",
  file: "db_backup_2026-11-15.sql.gz",
  createdAt: "2026-11-15T02:01:00Z",
  sizeBytes: 69 * 1024 * 1024,
  previousSizeBytes: 68 * 1024 * 1024,
  intact: true,
  ...overrides,
});

const setUp = (recipients: string[] = ["ops@example.com"]) => {
  const reader = mock<IBackupStatusReader>();
  const policy = mock<IServiceAlertPolicyProvider>();
  policy.getPolicy.mockResolvedValue({ recipients, failuresBeforeAlert: 3 });
  const notifier = mock<IServiceAlertNotifier>();
  notifier.notify.mockResolvedValue(recipients.length);
  const logger = mock<ILogger>();
  const alerts = new BackupAlerts(reader, policy, notifier, logger);
  return { alerts, reader, notifier, logger, policy };
};

describe("backup alerts (EV-86)", () => {
  it("sends nothing while the backups are fine", async () => {
    const { alerts, reader, notifier } = setUp();
    reader.read.mockResolvedValue(statusFile());

    await alerts.check(NOW);

    expect(notifier.notify).not.toHaveBeenCalled();
  });

  it("sends a problem once, then when the backups are fine again", async () => {
    const { alerts, reader, notifier } = setUp();
    reader.read.mockResolvedValue(statusFile({ intact: false }));

    await alerts.check(NOW);
    await alerts.check(NOW);

    expect(notifier.notify).toHaveBeenCalledOnce();
    expect(notifier.notify).toHaveBeenCalledWith(["ops@example.com"], {
      title: "Database backup problem",
      body: "The last backup (db_backup_2026-11-15.sql.gz) is not a valid gzip archive. The backups are made by the nightly cron of the server (02:00 UTC).",
    });

    reader.read.mockResolvedValue(statusFile());
    await alerts.check(NOW);
    expect(notifier.notify).toHaveBeenLastCalledWith(["ops@example.com"], {
      title: "Database backup is fine again",
      body: "The last nightly backup of the database is recent, complete and intact.",
    });
  });

  it("sends again when the problem changes", async () => {
    const { alerts, reader, notifier } = setUp();
    reader.read.mockResolvedValue(statusFile({ intact: false }));
    await alerts.check(NOW);

    reader.read.mockResolvedValue(null);
    await alerts.check(NOW);

    expect(notifier.notify).toHaveBeenCalledTimes(2);
  });

  it("sends a problem once an address is set (MET-19)", async () => {
    const { alerts, reader, notifier, policy } = setUp([]);
    reader.read.mockResolvedValue(null);
    await alerts.check(NOW);

    policy.getPolicy.mockResolvedValue({
      recipients: ["ops@example.com"],
      failuresBeforeAlert: 3,
    });
    notifier.notify.mockResolvedValue(1);
    await alerts.check(NOW);
    await alerts.check(NOW);

    expect(notifier.notify).toHaveBeenCalledOnce();
  });

  it("sends a problem again when no mail could leave (MET-19)", async () => {
    const { alerts, reader, notifier } = setUp();
    reader.read.mockResolvedValue(null);
    notifier.notify.mockResolvedValueOnce(0);

    await alerts.check(NOW);
    await alerts.check(NOW);
    await alerts.check(NOW);

    expect(notifier.notify).toHaveBeenCalledTimes(2);
  });

  it("only logs a problem without an address", async () => {
    const { alerts, reader, notifier, logger } = setUp([]);
    reader.read.mockResolvedValue(null);

    await alerts.check(NOW);

    expect(notifier.notify).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledWith(
      "Backup alert not sent, no address in monitoring.alerts.recipients: Database backup problem",
    );
  });

  it("sends a failed nightly run, then the next successful backup (EV-159)", async () => {
    const { alerts, reader, notifier } = setUp();
    reader.read.mockResolvedValue(
      statusFile({
        createdAt: "2026-11-14T02:01:00Z",
        lastFailureAt: "2026-11-15T02:00:07Z",
      }),
    );

    await alerts.check(NOW);
    await alerts.check(NOW);

    expect(notifier.notify).toHaveBeenCalledOnce();
    expect(notifier.notify).toHaveBeenCalledWith(["ops@example.com"], {
      title: "Database backup problem",
      body: "The last nightly run failed at 2026-11-15 02:00 UTC, after the last backup (2026-11-14 02:01 UTC): the backup kept is an older one. The backups are made by the nightly cron of the server (02:00 UTC).",
    });

    const nextNight = new Date("2026-11-16T03:00:00Z");
    reader.read.mockResolvedValue(
      statusFile({
        checkedAt: "2026-11-16T02:30:00Z",
        createdAt: "2026-11-16T02:01:00Z",
        lastFailureAt: "2026-11-15T02:00:07Z",
      }),
    );
    await alerts.check(nextNight);
    expect(notifier.notify).toHaveBeenLastCalledWith(["ops@example.com"], {
      title: "Database backup is fine again",
      body: "The last nightly backup of the database is recent, complete and intact.",
    });
  });

  it("reports the status and its problems", async () => {
    const { alerts, reader } = setUp();
    reader.read.mockResolvedValue(statusFile({ sizeBytes: 10 }));

    const report = await alerts.report(NOW);

    expect(report.status?.file).toBe("db_backup_2026-11-15.sql.gz");
    expect(report.problems.map((problem) => problem.kind)).toEqual([
      "too-small",
    ]);
  });
});
