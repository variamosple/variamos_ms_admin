import { Op, QueryTypes, type Sequelize } from "sequelize";
import type { HealthStatus } from "#src/Domain/MicroService/Entity/MicroServiceHealth.js";
import type { IHealthLogArchive } from "#src/Domain/MicroService/Repository/IHealthLogArchive.js";
import type {
  UptimeSlotCount,
  UptimeWindow,
} from "#src/Domain/MicroService/Service/UptimeSummary.js";
import { MicroServiceHealthLogModel } from "./MicroServiceHealthLogModel.js";

const DAY_MS = 24 * 60 * 60 * 1000;

/** Latest persisted health probe for a monitored service. */
export interface LatestHealthCheck {
  status: HealthStatus;
  responseTimeMs: number;
  checkedAt: Date;
}

interface DailySlotRow {
  serviceName: string;
  slot: number;
  checks: number;
  upChecks: number;
  downChecks: number;
  latencySumMs: number;
}

const utcDayBoundsForDailyStats = (
  window: UptimeWindow,
): {
  firstDailyTs: Date;
  lastDailyTs: Date;
  firstDailyDate: string;
  lastDailyDate: string;
  expectedDays: number;
} | null => {
  const slotMs =
    (window.until.getTime() - window.since.getTime()) /
    Math.max(1, window.slotStarts.length);
  // Daily aggregates only map cleanly onto slots of at least one full day.
  if (slotMs < DAY_MS) return null;

  const sinceUtcDay = Date.UTC(
    window.since.getUTCFullYear(),
    window.since.getUTCMonth(),
    window.since.getUTCDate(),
  );
  const firstDailyTs = new Date(
    sinceUtcDay < window.since.getTime() ? sinceUtcDay + DAY_MS : sinceUtcDay,
  );
  const lastDailyTs = new Date(
    Date.UTC(
      window.dayAgo.getUTCFullYear(),
      window.dayAgo.getUTCMonth(),
      window.dayAgo.getUTCDate(),
    ),
  );
  if (firstDailyTs >= lastDailyTs) return null;

  return {
    firstDailyTs,
    lastDailyTs,
    firstDailyDate: firstDailyTs.toISOString().slice(0, 10),
    lastDailyDate: lastDailyTs.toISOString().slice(0, 10),
    expectedDays: Math.round(
      (lastDailyTs.getTime() - firstDailyTs.getTime()) / DAY_MS,
    ),
  };
};

const mergeSlotCounts = (
  rows: readonly (UptimeSlotCount & { serviceName: string })[],
): Map<string, UptimeSlotCount[]> => {
  const byService = new Map<string, Map<number, UptimeSlotCount>>();
  for (const { serviceName, ...row } of rows) {
    let slots = byService.get(serviceName);
    if (!slots) {
      slots = new Map<number, UptimeSlotCount>();
      byService.set(serviceName, slots);
    }
    const existing = slots.get(row.slot);
    if (!existing) {
      slots.set(row.slot, { ...row });
    } else {
      existing.checks += row.checks;
      existing.upChecks += row.upChecks;
      existing.downChecks += row.downChecks;
      existing.latencySumMs += row.latencySumMs;
      existing.recentChecks += row.recentChecks;
      existing.recentUpChecks += row.recentUpChecks;
    }
  }
  const counts = new Map<string, UptimeSlotCount[]>();
  for (const [serviceName, slots] of byService) {
    counts.set(serviceName, Array.from(slots.values()));
  }
  return counts;
};

/**
 * Statistics computed by PostgreSQL from the health checks: pre-aggregated
 * daily rows serve historical days (D-30..D-1) while raw checks serve recent
 * hours and any day not yet aggregated.
 */
export class HealthLogStatistics implements IHealthLogArchive {
  public constructor(
    private readonly sequelize: Sequelize,
    private readonly schema: string,
  ) {}

  private table(name: string): string {
    return `"${this.schema}"."${name}"`;
  }

  /** Checks of each service since the start of the window, per slot. */
  public async uptimeCounts(
    serviceNames: string[],
    window: UptimeWindow,
  ): Promise<Map<string, UptimeSlotCount[]>> {
    if (serviceNames.length === 0) return new Map();

    const slotEnds = [...window.slotStarts.slice(1), window.until];
    const dailyBounds = utcDayBoundsForDailyStats(window);

    let dailyRows: (UptimeSlotCount & { serviceName: string })[] = [];
    let rawFilterSql = "checked_at >= :since";
    const rawReplacements: Record<string, unknown> = {
      serviceNames,
      since: window.since,
      dayAgo: window.dayAgo,
      slotEnds,
    };

    if (dailyBounds) {
      const preAggregated = await this.sequelize.query<DailySlotRow>(
        `SELECT service_name AS "serviceName",
                width_bucket(
                  stat_date::timestamp AT TIME ZONE 'UTC',
                  ARRAY[:slotEnds]::timestamp with time zone[]
                ) AS "slot",
                total_checks::int AS "checks",
                successful_checks::int AS "upChecks",
                failed_checks::int AS "downChecks",
                (avg_latency_ms::float8 * total_checks::float8) AS "latencySumMs"
           FROM ${this.table("microservice_daily_stats")}
          WHERE service_name IN (:serviceNames)
            AND stat_date >= :firstDailyDate::date
            AND stat_date < :lastDailyDate::date`,
        {
          replacements: {
            serviceNames,
            slotEnds,
            firstDailyDate: dailyBounds.firstDailyDate,
            lastDailyDate: dailyBounds.lastDailyDate,
          },
          type: QueryTypes.SELECT,
        },
      );

      if (preAggregated.length > 0) {
        dailyRows = preAggregated.map((row) => ({
          ...row,
          recentChecks: 0,
          recentUpChecks: 0,
        }));
        rawReplacements.firstDailyTs = dailyBounds.firstDailyTs;
        rawReplacements.lastDailyTs = dailyBounds.lastDailyTs;

        // When every requested service has all complete days aggregated, skip
        // scanning the historical span of microservice_health_logs completely.
        if (
          preAggregated.length ===
          serviceNames.length * dailyBounds.expectedDays
        ) {
          rawFilterSql =
            "((checked_at >= :since AND checked_at < :firstDailyTs) OR checked_at >= :lastDailyTs)";
        } else {
          rawReplacements.firstDailyDate = dailyBounds.firstDailyDate;
          rawReplacements.lastDailyDate = dailyBounds.lastDailyDate;
          rawFilterSql = `checked_at >= :since
            AND NOT (
              checked_at >= :firstDailyTs
              AND checked_at < :lastDailyTs
              AND EXISTS (
                SELECT 1
                  FROM ${this.table("microservice_daily_stats")} d
                 WHERE d.service_name = l.service_name
                   AND d.stat_date = (l.checked_at AT TIME ZONE 'UTC')::date
                   AND d.stat_date >= :firstDailyDate::date
                   AND d.stat_date < :lastDailyDate::date
              )
            )`;
        }
      }
    }

    // width_bucket gives the number of slot ends at or before the check: the
    // index of its slot, UPTIME_SLOTS after the end of the window.
    const rawRows = await this.sequelize.query<
      UptimeSlotCount & { serviceName: string }
    >(
      `SELECT l.service_name AS "serviceName",
              width_bucket(l.checked_at, ARRAY[:slotEnds]::timestamp with time zone[]) AS "slot",
              count(*)::int AS "checks",
              count(*) FILTER (WHERE l.status = 'UP')::int AS "upChecks",
              count(*) FILTER (WHERE l.status = 'DOWN')::int AS "downChecks",
              sum(l.response_time_ms)::float8 AS "latencySumMs",
              count(*) FILTER (WHERE l.checked_at >= :dayAgo)::int AS "recentChecks",
              count(*) FILTER (WHERE l.checked_at >= :dayAgo AND l.status = 'UP')::int
                AS "recentUpChecks"
         FROM ${this.table("microservice_health_logs")} l
        WHERE l.service_name IN (:serviceNames) AND ${rawFilterSql}
        GROUP BY 1, 2`,
      {
        replacements: rawReplacements,
        type: QueryTypes.SELECT,
      },
    );

    return mergeSlotCounts([...dailyRows, ...rawRows]);
  }

  /**
   * Latest check of each service (optionally bounded by `since`) in a single
   * LATERAL index lookup per service, eliminating per-service N+1 queries.
   */
  public async latestChecks(
    serviceNames: string[],
    since?: Date,
  ): Promise<Map<string, LatestHealthCheck>> {
    if (serviceNames.length === 0) return new Map();
    const sinceClause = since ? "AND checked_at >= :since" : "";
    const rows = await this.sequelize.query<
      LatestHealthCheck & { serviceName: string }
    >(
      `SELECT name AS "serviceName",
              last.status,
              last.response_time_ms AS "responseTimeMs",
              last.checked_at AS "checkedAt"
         FROM unnest(ARRAY[:serviceNames]::text[]) AS name
        CROSS JOIN LATERAL (
              SELECT status, response_time_ms, checked_at
                FROM ${this.table("microservice_health_logs")}
               WHERE service_name = name ${sinceClause}
               ORDER BY checked_at DESC, id DESC
               LIMIT 1
             ) AS last`,
      {
        replacements: since ? { serviceNames, since } : { serviceNames },
        type: QueryTypes.SELECT,
      },
    );
    return new Map(
      rows.map((row) => [
        row.serviceName,
        {
          status: row.status,
          responseTimeMs: row.responseTimeMs,
          checkedAt:
            row.checkedAt instanceof Date
              ? row.checkedAt
              : new Date(row.checkedAt),
        },
      ]),
    );
  }

  /** Status of the last check of each service since `since`. */
  public async lastStatuses(
    serviceNames: string[],
    since: Date,
  ): Promise<Map<string, HealthStatus>> {
    const latest = await this.latestChecks(serviceNames, since);
    return new Map(
      Array.from(latest.entries()).map(([name, check]) => [name, check.status]),
    );
  }

  /**
   * Saves one row per service and day (UTC) for the days in [from, to) that
   * have none yet; returns the number of rows saved.
   */
  public async aggregateDays(from: Date, to: Date): Promise<number> {
    const saved = await this.sequelize.query(
      `INSERT INTO ${this.table("microservice_daily_stats")}
              (service_name, stat_date, uptime_percentage, avg_latency_ms,
               total_checks, successful_checks, degraded_checks, failed_checks,
               created_at)
       SELECT service_name,
              (checked_at AT TIME ZONE 'UTC')::date,
              round(100.0 * count(*) FILTER (WHERE status = 'UP') / count(*), 2),
              round(avg(response_time_ms))::int,
              count(*),
              count(*) FILTER (WHERE status = 'UP'),
              count(*) FILTER (WHERE status = 'DEGRADED'),
              count(*) FILTER (WHERE status NOT IN ('UP', 'DEGRADED')),
              now()
         FROM ${this.table("microservice_health_logs")}
        WHERE checked_at >= :from AND checked_at < :to
        GROUP BY 1, 2
       ON CONFLICT (service_name, stat_date) DO NOTHING
       RETURNING id`,
      { replacements: { from, to }, type: QueryTypes.SELECT },
    );
    return saved.length;
  }

  public async purgeChecksBefore(cutoff: Date): Promise<number> {
    return await MicroServiceHealthLogModel.destroy({
      where: { checkedAt: { [Op.lt]: cutoff } },
    });
  }
}
