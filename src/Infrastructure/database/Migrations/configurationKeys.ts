import { QueryTypes, type Transaction } from "sequelize";
import logger from "#src/common/logger.js";
import type { MigrationContext } from "./MigrationContext.js";

/** A configuration key that a migration adds with its default value. */
export interface ConfigurationKeyRow {
  key: string;
  value: unknown;
  type: string;
  description: string;
  /** Tab of the configuration screen; "general" when left out. */
  category?: string;
  /** Shown but never changed through the API; false when left out. */
  readOnly?: boolean;
}

/**
 * Adds the keys of the admin that are missing, in one transaction (its own,
 * or the one given). A key already there keeps the value an administrator
 * gave it. The migrations
 * 0002, 0010 and 0011 hold their own copy of this statement: an applied
 * migration never changes.
 */
export async function addConfigurationKeys(
  { sequelize, schema }: MigrationContext,
  migrationName: string,
  rows: readonly ConfigurationKeyRow[],
  // The transaction of a migration that does more than add keys
  outer?: Transaction,
): Promise<void> {
  const added: string[] = [];
  const addAll = async (transaction: Transaction) => {
    for (const row of rows) {
      const inserted = await sequelize.query<{ key: string }>(
        `INSERT INTO "${schema}"."configurations"
           ("key", "value", "type", "category", "requires_mfa", "is_secret",
            "environment_scope", "is_read_only", "target_services",
            "description", "updated_by", "created_at", "updated_at")
         VALUES (:key, CAST(:value AS jsonb), :type, :category, false, false,
            'all', :readOnly, ARRAY['variamos_ms_admin']::varchar(50)[],
            :description, 'system_migration', now(), now())
         ON CONFLICT ("key") DO NOTHING
         RETURNING "key"`,
        {
          replacements: {
            ...row,
            category: row.category ?? "general",
            readOnly: row.readOnly ?? false,
            value: JSON.stringify(row.value),
          },
          type: QueryTypes.SELECT,
          transaction,
        },
      );
      added.push(...inserted.map((r) => r.key));
    }
  };
  if (outer) {
    await addAll(outer);
  } else {
    await sequelize.transaction(addAll);
  }
  logger.info(
    `[MIGRATION] ${migrationName}: ${added.length} key(s) added (${added.join(", ") || "none"}), ${rows.length - added.length} already present and left untouched`,
  );
}
