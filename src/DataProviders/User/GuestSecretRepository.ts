import { QueryTypes, type Sequelize } from "sequelize";
import type { IGuestSecretRepository } from "#src/Domain/User/Repository/IGuestSecretRepository.js";

// The table of migration 0037
const GUEST_SECRET_TABLE = "guest_secret";

/**
 * The hashed secrets of the guests (EV-146, SEC-14). The identifier is
 * stored in lowercase, as the sign-in reads it.
 */
export class GuestSecretRepositoryImpl implements IGuestSecretRepository {
  public constructor(
    private readonly sequelize: Sequelize,
    private readonly schema: string,
  ) {}

  private get table(): string {
    return `"${this.schema}"."${GUEST_SECRET_TABLE}"`;
  }

  public async secretHashOf(guestId: string): Promise<string | null> {
    const [row] = await this.sequelize.query<{ secret_hash: string }>(
      `SELECT "secret_hash" FROM ${this.table} WHERE "guest_id" = :guestId`,
      {
        replacements: { guestId: guestId.toLowerCase() },
        type: QueryTypes.SELECT,
      },
    );
    return row?.secret_hash ?? null;
  }

  public async keep(guestId: string, secretHash: string): Promise<boolean> {
    const rows = await this.sequelize.query<{ guest_id: string }>(
      `INSERT INTO ${this.table} ("guest_id", "secret_hash")
       VALUES (:guestId, :secretHash)
       ON CONFLICT ("guest_id") DO NOTHING
       RETURNING "guest_id"`,
      {
        replacements: { guestId: guestId.toLowerCase(), secretHash },
        type: QueryTypes.SELECT,
      },
    );
    return rows.length > 0;
  }

  public async markUsed(guestId: string): Promise<void> {
    await this.sequelize.query(
      `UPDATE ${this.table} SET "last_used_at" = now()
        WHERE "guest_id" = :guestId`,
      { replacements: { guestId: guestId.toLowerCase() } },
    );
  }
}
