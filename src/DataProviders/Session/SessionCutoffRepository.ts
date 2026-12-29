import { QueryTypes, type Sequelize, type Transaction } from "sequelize";
import type { TransactionScope } from "#src/Domain/Core/Entity/TransactionScope.js";
import type { ISessionCutoffRepository } from "#src/Domain/Session/ISessionCutoffRepository.js";
import { transactionOf } from "../transactionOf.js";

// The table of migration 0042
const USER_SESSION_CUTOFF_TABLE = "user_session_cutoff";

const tableOf = (schema: string) =>
  `"${schema}"."${USER_SESSION_CUTOFF_TABLE}"`;

/**
 * Ends every session of the account signed in before `atSeconds`, in the
 * transaction given: also written by the password changes, with the new
 * password. The later of the two times is kept. An unknown account is left
 * alone, so that a cut written before an action never fails it.
 */
export async function cutSessions(
  sequelize: Sequelize,
  schema: string,
  { userId, atSeconds }: { userId: string; atSeconds: number },
  transaction?: Transaction,
): Promise<void> {
  await sequelize.query(
    `INSERT INTO ${tableOf(schema)} ("user_id", "cutoff_at")
     SELECT "id", to_timestamp(:atSeconds) FROM "${schema}"."user"
      WHERE "id" = :userId
     ON CONFLICT ("user_id") DO UPDATE
       SET "cutoff_at" = GREATEST(${tableOf(schema)}."cutoff_at",
                                  EXCLUDED."cutoff_at")`,
    { replacements: { userId, atSeconds }, transaction },
  );
}

/** The time before which the sessions of each account are refused (EV-163). */
export class SessionCutoffRepositoryImpl implements ISessionCutoffRepository {
  public constructor(
    private readonly sequelize: Sequelize,
    private readonly schema: string,
  ) {}

  public async cutAll(
    userId: string,
    atSeconds: number,
    scope?: TransactionScope,
  ): Promise<void> {
    await cutSessions(
      this.sequelize,
      this.schema,
      { userId, atSeconds },
      transactionOf(scope, this.sequelize),
    );
  }

  public async cutoffOf(userId: string): Promise<number | null> {
    const [row] = await this.sequelize.query<{ cutoff: string | number }>(
      `SELECT floor(extract(epoch FROM "cutoff_at")) AS "cutoff"
         FROM ${tableOf(this.schema)} WHERE "user_id" = :userId`,
      { replacements: { userId }, type: QueryTypes.SELECT },
    );
    return row ? Number(row.cutoff) : null;
  }
}
