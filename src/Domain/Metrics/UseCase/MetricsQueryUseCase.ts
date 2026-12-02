import type { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import type { Metric } from "#src/Domain/Metrics/Entity/Metric.js";
import type { MetricsFilter } from "#src/Domain/Metrics/Entity/MetricsFilter.js";
import type { MetricsPeriod } from "#src/Domain/Metrics/Entity/MetricsPeriod.js";
import type { IMetricsRepository } from "#src/Domain/Metrics/Repository/IMetricsRepository.js";

const TWO_YEARS_MS = 1000 * 60 * 60 * 24 * 365 * 2;

// A day ("2026-12-01"), read by the database in the time zone of the
// request, or an instant ("2026-12-01T10:00:00Z"). JavaScript takes "2026"
// or "1" as dates too, which PostgreSQL refuses (MET-16)
const ISO_DATE =
  /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:\d{2})?)?$/;

// The day must exist: JavaScript turns 2026-02-30 into March 2
const isIsoDate = (value: string): boolean => {
  if (!ISO_DATE.test(value) || Number.isNaN(new Date(value).getTime())) {
    return false;
  }
  const day = value.slice(0, 10);
  return new Date(`${day}T00:00:00Z`).toISOString().startsWith(day);
};

// Why a period is refused, or null when the charts can be read over it
const periodError = (start: string, end: string): string | null => {
  if (!start || !end) return "startDate and endDate are required.";
  if (!isIsoDate(start) || !isIsoDate(end)) {
    return "startDate and endDate must be dates, such as 2026-12-01.";
  }
  const startDate = new Date(start);
  const endDate = new Date(end);
  if (startDate > endDate) return "startDate must be less than endDate.";
  if (endDate.getTime() - startDate.getTime() > TWO_YEARS_MS) {
    return "The difference between startDate and endDate must not be greater than 2 years.";
  }
  return null;
};

// A zone name as a browser gives it ("America/Bogota", "UTC"). An offset
// ("+05:00") is refused: PostgreSQL reads its sign the other way round.
const ZONE_NAME = /^[A-Za-z][A-Za-z0-9_+\-/]{0,63}$/;

const isTimeZone = (zone: string): boolean => {
  if (!ZONE_NAME.test(zone)) return false;
  try {
    return Boolean(
      Intl.DateTimeFormat("en", { timeZone: zone }).resolvedOptions().timeZone,
    );
  } catch {
    return false;
  }
};

// Why a time zone is refused; none given is UTC
const zoneError = (zone: string | undefined): string | null =>
  zone === undefined || isTimeZone(zone)
    ? null
    : "timeZone must be a time zone name, such as America/Bogota.";

export class MetricsQueryUseCase {
  public constructor(private readonly metricsRepository: IMetricsRepository) {}

  public getMetrics(
    request: RequestModel<MetricsPeriod | undefined>,
  ): Promise<ResponseModel<Metric[]>> {
    const period = request.data;
    const error =
      period &&
      (periodError(period.startDate, period.endDate) ??
        zoneError(period.timeZone));
    if (error) {
      return new ResponseModel<Metric[]>(
        request.transactionId,
      ).withErrorPromise(DomainErrorCodes.INVALID_INPUT, error);
    }
    return this.metricsRepository.getMetrics(request);
  }

  public queryMetric(
    request: RequestModel<MetricsFilter>,
  ): Promise<ResponseModel<Metric>> {
    const defaultResponse = new ResponseModel<Metric>(request.transactionId);
    const data = request.data;

    if (!data?.getId()) {
      return defaultResponse.withErrorPromise(
        DomainErrorCodes.INVALID_INPUT,
        "id is required.",
      );
    }
    const timeZone = data.getTimeZone();
    const error =
      periodError(data.getStartDate(), data.getEndDate()) ??
      zoneError(timeZone);
    if (error) {
      return defaultResponse.withErrorPromise(
        DomainErrorCodes.INVALID_INPUT,
        error,
      );
    }

    return this.metricsRepository.queryMetric(request);
  }
}
