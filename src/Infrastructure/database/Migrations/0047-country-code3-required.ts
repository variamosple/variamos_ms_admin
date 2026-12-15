import { QueryTypes, type Transaction } from "sequelize";
import logger from "#src/common/logger.js";
import {
  type MigrationContext,
  refuseRollback,
  type SchemaMigration,
} from "./MigrationContext.js";

const MIGRATION = "0047-country-code3-required";

export const COUNTRY_CODE3_CHECK = "country_code3_format";

// The rule of the domain (Domain/Countries/Entity/Country.ts): three capital
// letters, ISO 3166-1 alpha-3
export const COUNTRY_CODE3_PATTERN = "^[A-Z]{3}$";

/** Countries whose code3 is missing or out of the rule. */
export class CountryCode3Error extends Error {
  public constructor(rows: number) {
    super(
      `${MIGRATION}: ${rows} country row(s) without three capital letters ` +
        "in code3. Which code they take is a decision: set them by hand " +
        "first, then start again.",
    );
    this.name = "CountryCode3Error";
  }
}

const hasCode3 = async (
  { sequelize, schema }: MigrationContext,
  transaction: Transaction,
): Promise<boolean> => {
  const [row] = await sequelize.query<{ count: number }>(
    `SELECT count(*)::int AS "count" FROM information_schema.columns
      WHERE table_schema = :schema AND table_name = 'country'
        AND column_name = 'code3'`,
    { replacements: { schema }, type: QueryTypes.SELECT, transaction },
  );
  return row?.count === 1;
};

/**
 * Makes country.code3 required, in the format the domain demands (EV-94
 * V3c). The domain refuses a country without it, so a single such row
 * failed the whole list of countries with a 500. Refuses to go on while a
 * row breaks the rule: which code it takes is a decision, never a
 * migration. 243 rows: the table is locked for an instant.
 */
export const countryCode3Required: SchemaMigration = {
  name: MIGRATION,
  up: async ({ context }: { context: MigrationContext }) => {
    const { sequelize, schema } = context;
    const table = `"${schema}"."country"`;
    const done = await sequelize.transaction(async (transaction) => {
      // The country table belongs to the shared schema, not to the baseline
      if (!(await hasCode3(context, transaction))) return false;
      // Taken first, so that no row out of the rule comes in after the count
      await sequelize.query(`LOCK TABLE ${table} IN SHARE ROW EXCLUSIVE MODE`, {
        transaction,
      });
      const [outside] = await sequelize.query<{ rows: number }>(
        `SELECT count(*)::int AS "rows" FROM ${table}
          WHERE "code3" IS NULL OR "code3" !~ :pattern`,
        {
          replacements: { pattern: COUNTRY_CODE3_PATTERN },
          type: QueryTypes.SELECT,
          transaction,
        },
      );
      if (outside && outside.rows > 0) {
        throw new CountryCode3Error(outside.rows);
      }
      await sequelize.query(
        `ALTER TABLE ${table} ALTER COLUMN "code3" SET NOT NULL`,
        { transaction },
      );
      const [existing] = await sequelize.query<{ found: boolean }>(
        `SELECT EXISTS (
           SELECT 1 FROM pg_constraint
            WHERE conname = :check AND conrelid = :table::regclass
         ) AS "found"`,
        {
          replacements: { check: COUNTRY_CODE3_CHECK, table },
          type: QueryTypes.SELECT,
          transaction,
        },
      );
      if (!existing?.found) {
        await sequelize.query(
          `ALTER TABLE ${table} ADD CONSTRAINT "${COUNTRY_CODE3_CHECK}"
             CHECK ("code3" ~ '${COUNTRY_CODE3_PATTERN}')`,
          { transaction },
        );
      }
      return true;
    });
    logger.info(
      done
        ? `[MIGRATION] ${MIGRATION}: country.code3 required, three capital letters`
        : `[MIGRATION] ${MIGRATION}: no country.code3 column, nothing to do`,
    );
  },
  // Going back would let a country without its code3 fail the list again
  down: refuseRollback("required country code3"),
};
