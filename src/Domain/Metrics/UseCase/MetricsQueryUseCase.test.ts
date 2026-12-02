import { type MockProxy, mock } from "vitest-mock-extended";
import { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import { Metric } from "#src/Domain/Metrics/Entity/Metric.js";
import { MetricsFilter } from "#src/Domain/Metrics/Entity/MetricsFilter.js";
import type { IMetricsRepository } from "#src/Domain/Metrics/Repository/IMetricsRepository.js";
import { MetricsQueryUseCase } from "./MetricsQueryUseCase.js";

describe("MetricsQueryUseCase - Unit Tests", () => {
  let useCase: MetricsQueryUseCase;
  let mockMetricsRepository: MockProxy<IMetricsRepository>;

  beforeEach(() => {
    mockMetricsRepository = mock<IMetricsRepository>();
    useCase = new MetricsQueryUseCase(mockMetricsRepository);
  });

  describe("getMetrics", () => {
    test("should retrieve metrics successfully", async () => {
      const mockMetrics = [
        Metric.builder()
          .setId("metric-1")
          .setTitle("Test Metric")
          .setChartType("bar")
          .setDefaultFilter("yearly")
          .build(),
      ];
      const mockResponse = new ResponseModel<Metric[]>("tx-1").withResponse(
        mockMetrics,
      );
      mockMetricsRepository.getMetrics.mockResolvedValue(mockResponse);

      const req = new RequestModel<undefined>("tx-1");
      const res = await useCase.getMetrics(req);

      expect(res.data).toBe(mockMetrics);
      expect(mockMetricsRepository.getMetrics).toHaveBeenCalledWith(req);
    });

    test("reads every chart over a valid period", async () => {
      mockMetricsRepository.getMetrics.mockResolvedValue(
        new ResponseModel<Metric[]>("tx-p").withResponse([]),
      );
      const req = new RequestModel("tx-p", {
        startDate: "2026-09-01",
        endDate: "2026-09-30",
      });

      await useCase.getMetrics(req);

      expect(mockMetricsRepository.getMetrics).toHaveBeenCalledWith(req);
    });

    test.each(["America/Bogota", "UTC", "Asia/Calcutta", "Etc/GMT+5"])(
      "reads the charts in the zone %s",
      async (timeZone) => {
        mockMetricsRepository.getMetrics.mockResolvedValue(
          new ResponseModel<Metric[]>("tx-z").withResponse([]),
        );
        const req = new RequestModel("tx-z", {
          startDate: "2026-09-01",
          endDate: "2026-09-30",
          timeZone,
        });

        const res = await useCase.getMetrics(req);

        expect(res.errorCode).toBeUndefined();
        expect(mockMetricsRepository.getMetrics).toHaveBeenCalledWith(req);
      },
    );

    test.each([
      "Mars/Olympus",
      "+05:00",
      "",
      "America/Bogota'; DROP TABLE x; --",
      `Europe/${"x".repeat(70)}`,
    ])("refuses the zone %j without reading the database", async (timeZone) => {
      const res = await useCase.getMetrics(
        new RequestModel("tx-z", {
          startDate: "2026-09-01",
          endDate: "2026-09-30",
          timeZone,
        }),
      );

      expect(res.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
      expect(res.message).toContain("timeZone");
      expect(mockMetricsRepository.getMetrics).not.toHaveBeenCalled();
    });

    test.each([
      ["2026-09-01", "2026-09-30"],
      ["2026-09-01T00:00:00Z", "2026-09-30T23:59:59.999Z"],
      ["2026-09-01T00:00", "2026-09-30T05:00:00-05:00"],
    ])("reads the period from %s to %s", async (startDate, endDate) => {
      vi.mocked(mockMetricsRepository.getMetrics).mockResolvedValue(
        new ResponseModel("tx-ok"),
      );

      await useCase.getMetrics(
        new RequestModel("tx-ok", { startDate, endDate }),
      );

      // Sent as received: a day stays a day of the requested time zone
      expect(mockMetricsRepository.getMetrics).toHaveBeenCalledWith(
        expect.objectContaining({ data: { startDate, endDate } }),
      );
    });

    test.each([
      [{ startDate: "2026-09-01", endDate: "" }, "required"],
      [{ startDate: "2026-09-01", endDate: "soon" }, "must be dates"],
      // JavaScript reads them as dates, PostgreSQL does not (MET-16)
      [{ startDate: "2026", endDate: "2026-09-01" }, "must be dates"],
      [{ startDate: "1", endDate: "2026-09-01" }, "must be dates"],
      [{ startDate: "2026-09-01", endDate: "Sep 30 2026" }, "must be dates"],
      [{ startDate: "2026-02-30", endDate: "2026-03-01" }, "must be dates"],
      [{ startDate: "2026-09-30", endDate: "2026-09-01" }, "less than"],
      [{ startDate: "2023-01-01", endDate: "2026-01-01" }, "2 years"],
    ])(
      "refuses the period %j without reading the database",
      async (period, message) => {
        const res = await useCase.getMetrics(new RequestModel("tx-p", period));

        expect(res.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
        expect(res.message).toContain(message);
        expect(mockMetricsRepository.getMetrics).not.toHaveBeenCalled();
      },
    );
  });

  describe("queryMetric", () => {
    // The bounds of a period: one day, and two years of 365 days, are read
    test.each([
      ["a single day", "2026-09-01", "2026-09-01"],
      ["two years of 365 days", "2025-01-01", "2027-01-01"],
    ])("reads a period of %s", async (_name, startDate, endDate) => {
      mockMetricsRepository.queryMetric.mockResolvedValue(
        new ResponseModel("tx-b"),
      );

      const res = await useCase.queryMetric(
        new RequestModel(
          "tx-b",
          MetricsFilter.builder()
            .setId("daily_visits")
            .setStartDate(startDate)
            .setEndDate(endDate)
            .build(),
        ),
      );

      expect(res.errorCode).toBeUndefined();
      expect(mockMetricsRepository.queryMetric).toHaveBeenCalledTimes(1);
    });

    test("refuses a time zone that is not a zone name (MET-22)", async () => {
      const res = await useCase.queryMetric(
        new RequestModel(
          "tx-z",
          MetricsFilter.builder()
            .setId("visits_by_hour")
            .setStartDate("2026-09-01")
            .setEndDate("2026-09-30")
            .setTimeZone("+05:00")
            .build(),
        ),
      );

      expect(res.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
      expect(res.message).toContain("timeZone");
      expect(mockMetricsRepository.queryMetric).not.toHaveBeenCalled();
    });

    test("should return error if filter id is missing", async () => {
      const filter = MetricsFilter.builder()
        .setStartDate("2026-01-01")
        .setEndDate("2026-06-30")
        .build();
      const req = new RequestModel<MetricsFilter>("tx-2", filter);

      const res = await useCase.queryMetric(req);

      expect(res.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
      expect(res.message).toBe("id is required.");
      expect(mockMetricsRepository.queryMetric).not.toHaveBeenCalled();
    });

    test("should return error if startDate is missing", async () => {
      const filter = MetricsFilter.builder()
        .setId("metric-1")
        .setEndDate("2026-06-30")
        .build();
      const req = new RequestModel<MetricsFilter>("tx-2", filter);

      const res = await useCase.queryMetric(req);

      expect(res.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
      expect(res.message).toBe("startDate and endDate are required.");
    });

    test("should return error if endDate is missing", async () => {
      const filter = MetricsFilter.builder()
        .setId("metric-1")
        .setStartDate("2026-01-01")
        .build();
      const req = new RequestModel<MetricsFilter>("tx-2", filter);

      const res = await useCase.queryMetric(req);

      expect(res.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
      expect(res.message).toBe("startDate and endDate are required.");
    });

    test("should return error if startDate is greater than endDate", async () => {
      const filter = MetricsFilter.builder()
        .setId("metric-1")
        .setStartDate("2026-07-01")
        .setEndDate("2026-06-30")
        .build();
      const req = new RequestModel<MetricsFilter>("tx-2", filter);

      const res = await useCase.queryMetric(req);

      expect(res.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
      expect(res.message).toBe("startDate must be less than endDate.");
    });

    test("should return error if the gap between dates is greater than 2 years", async () => {
      const filter = MetricsFilter.builder()
        .setId("metric-1")
        .setStartDate("2020-01-01")
        .setEndDate("2023-01-01")
        .build();
      const req = new RequestModel<MetricsFilter>("tx-2", filter);

      const res = await useCase.queryMetric(req);

      expect(res.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
      expect(res.message).toBe(
        "The difference between startDate and endDate must not be greater than 2 years.",
      );
    });

    test("should query metric successfully with valid filters", async () => {
      const filter = MetricsFilter.builder()
        .setId("metric-1")
        .setStartDate("2026-01-01")
        .setEndDate("2026-06-30")
        .build();
      const req = new RequestModel<MetricsFilter>("tx-2", filter);

      const mockMetric = Metric.builder()
        .setId("metric-1")
        .setTitle("Test Metric")
        .setChartType("bar")
        .setDefaultFilter("yearly")
        .build();
      const mockResponse = new ResponseModel<Metric>("tx-2").withResponse(
        mockMetric,
      );
      mockMetricsRepository.queryMetric.mockResolvedValue(mockResponse);

      const res = await useCase.queryMetric(req);

      expect(res.data).toBe(mockMetric);
      expect(mockMetricsRepository.queryMetric).toHaveBeenCalledWith(req);
    });
  });
});
