import logger from "#src/common/logger.js";
import { PLAIN_SCHEMA } from "./0015-versioned-functions.js";
import { yearlyVisits as yearlyVisitsByName } from "./0018-usage-metrics.js";
import type { MigrationContext, SchemaMigration } from "./MigrationContext.js";

const MIGRATION = "0038-yearly-visits-country-code";

// The map of the visits by country (EV-147 lot 3, FEA-01): the page draws a
// country from its ISO code ("CO"), and 0018 gave the name ("Colombia"), so
// the map stayed empty. Each row is now [code, visits]; the visits whose
// country is unknown (no code, or a code missing from "country") come in one
// row whose code is NULL, which the map leaves out. Same signature: the
// callers, get_metrics() among them, change nothing.
const yearlyVisitsByCode = (
  s: string,
) => `CREATE OR REPLACE FUNCTION ${s}.get_yearly_visits_metrics()
RETURNS TABLE(char_data JSON) AS $$
DECLARE
    chart_rows JSON;
BEGIN
    IF to_regclass('${s}.page_visit') IS NOT NULL AND to_regclass('${s}.country') IS NOT NULL THEN
        SELECT json_object_agg(visit_year, countries) INTO chart_rows
        FROM (
            SELECT visit_year,
                   json_agg(json_build_array(country_code, total) ORDER BY country_code NULLS LAST) AS countries
            FROM (
                SELECT EXTRACT(YEAR FROM pv.visit_date)::TEXT AS visit_year,
                       c.code AS country_code, count(*) AS total
                FROM ${s}.page_visit pv
                LEFT JOIN ${s}.country c ON c.code = pv.country_code
                GROUP BY 1, 2
            ) AS by_country
            GROUP BY visit_year
        ) AS by_year;
    ELSIF to_regclass('${s}.page_visit') IS NOT NULL THEN
        SELECT json_object_agg(visit_year, countries) INTO chart_rows
        FROM (
            SELECT visit_year, json_agg(json_build_array(NULL, total)) AS countries
            FROM (
                SELECT EXTRACT(YEAR FROM visit_date)::TEXT AS visit_year, count(*) AS total
                FROM ${s}.page_visit GROUP BY 1
            ) AS by_year_only
            GROUP BY visit_year
        ) AS by_year;
    END IF;
    RETURN QUERY SELECT ${s}.metrics_chart('yearly_visits', 'Yearly visits', 'geo', 'Country',
        EXTRACT(YEAR FROM current_date)::TEXT, NULL, chart_rows);
END;
$$ LANGUAGE plpgsql STABLE;`;

const replaceWith =
  (statement: (s: string) => string, done: string) =>
  async ({ context }: { context: MigrationContext }) => {
    const { sequelize, schema } = context;
    if (!PLAIN_SCHEMA.test(schema)) {
      throw new Error(
        `${MIGRATION}: the schema name "${schema}" is not a plain name.`,
      );
    }
    await sequelize.query(statement(schema));
    logger.info(`[MIGRATION] ${MIGRATION}: ${done}`);
  };

export const yearlyVisitsCountryCode: SchemaMigration = {
  name: MIGRATION,
  up: replaceWith(
    yearlyVisitsByCode,
    "the visits by country give the ISO code of each country",
  ),
  // The text of 0018: country names, which the map does not read
  down: replaceWith(
    yearlyVisitsByName,
    "the visits by country give country names again",
  ),
};
