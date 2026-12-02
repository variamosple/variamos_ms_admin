import type { NextFunction, Request, Response } from "express";
import { mock } from "vitest-mock-extended";

vi.mock("@variamosple/variamos-security", () => ({
  hasPermissions: () => (_req: Request, _res: Response, next: NextFunction) => {
    next();
  },
}));

import { readFileSync } from "node:fs";
import express from "express";
import request from "supertest";
import { z } from "zod";
import { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import { Metric } from "#src/Domain/Metrics/Entity/Metric.js";
import type { MetricsQueryUseCase } from "#src/Domain/Metrics/UseCase/MetricsQueryUseCase.js";
import { createMetricsRouter, METRICS_V1_ROUTE } from "../MetricsV1Router.js";

/*
 * Response contract of the map of the visits by country (EV-147 lot 3,
 * FEA-01). The answer is in fixtures/yearly-visits.contract.json, which the
 * migration test checks against the database function (0038) and which the
 * screen can read in its own tests (EV-150 lot 1). VariaMosAdmin reads it
 * in src/features/metrics-dashboard: useGeoChartData takes one year of the
 * "data" object, GeoChart reads row[0] as an ISO code, in any case, and
 * row[1] as the visits; a null code (country unknown) is left out of the
 * map. A row renamed, reordered or typed otherwise fails here first.
 */

const yearlyVisits: unknown = JSON.parse(
  readFileSync(
    new URL("./fixtures/yearly-visits.contract.json", import.meta.url),
    "utf8",
  ),
);

// Two capital letters: the codes of the "country" table, which the map
// draws in lower case
const countryRow = z.tuple([
  z.nullable(z.string().regex(/^[A-Z]{2}$/)),
  z.int(),
]);
const yearlyVisitsData = z.record(
  z.string().regex(/^\d{4}$/),
  z.array(countryRow),
);
const yearlyVisitsAnswer = z.looseObject({
  transactionId: z.optional(z.string()),
  data: z.looseObject({
    id: z.literal("yearly_visits"),
    chartType: z.literal("geo"),
    defaultFilter: z.string(),
    data: yearlyVisitsData,
  }),
});

describe("contract of the visits by country (FEA-01)", () => {
  it("gives a code or null, then the visits, in each row of the fixture", () => {
    const rows = yearlyVisitsData.parse(yearlyVisits);

    expect(Object.values(rows).flat()).toContainEqual([null, 1]);
    expect(Object.values(rows).flat()).toContainEqual(["CO", 2]);
  });

  it("answers GET /v1/metrics/yearly_visits in the shape the map reads", async () => {
    const useCase = mock<MetricsQueryUseCase>();
    useCase.queryMetric.mockResolvedValue(
      new ResponseModel<Metric>("queryMetric").withResponse(
        Metric.builder()
          .setId("yearly_visits")
          .setTitle("Yearly visits")
          .setChartType("geo")
          .setDefaultFilter("2026")
          .setFilters([])
          .setLabelKey("Country")
          .setData(yearlyVisits as object)
          .build(),
      ),
    );
    const app = express().use(METRICS_V1_ROUTE, createMetricsRouter(useCase));

    const res = await request(app).get(`${METRICS_V1_ROUTE}/yearly_visits`);

    expect(res.status).toBe(200);
    expect(yearlyVisitsAnswer.parse(res.body).data.data).toEqual(yearlyVisits);
  });

  it("rejects the country names that 0018 gave", () => {
    expect(
      yearlyVisitsData.safeParse({ "2026": [["Colombia", 2]] }).success,
    ).toBe(false);
  });
});
