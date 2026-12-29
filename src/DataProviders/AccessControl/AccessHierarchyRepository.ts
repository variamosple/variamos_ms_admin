import { QueryTypes, type Sequelize } from "sequelize";
import type {
  AccountPermissions,
  IAccessHierarchyRepository,
} from "#src/Domain/AccessControl/IAccessHierarchyRepository.js";
import {
  PROTECTED_ROLE_KEYS,
  type ProtectedRoles,
  protectedRolesOf,
} from "#src/Domain/AccessControl/ProtectedRoles.js";
import VARIAMOS_ORM, { DB_SCHEMA } from "#src/Infrastructure/VariamosORM.js";
import { runWithTransaction, transactionOf } from "../transactionOf.js";

// Dedicated two-key advisory lock for serializing RBAC hierarchy checks and mutations
const RBAC_LOCK_NAMESPACE = 198_471;
const RBAC_LOCK_KEY = 1;

// The account id is compared as text: user.id is text in production, and
// casting the id given to uuid failed there (operator text = uuid). The
// routes give account ids in lower case (routeIds.ts), so that the guard
// finds the same account as the operation.
export class AccessHierarchyRepositoryImpl
  implements IAccessHierarchyRepository
{
  public constructor(
    private readonly sequelize: Sequelize = VARIAMOS_ORM,
    private readonly schema: string = DB_SCHEMA,
  ) {}

  private activeTransaction() {
    return transactionOf(undefined, this.sequelize);
  }

  public async inLock<T>(work: () => Promise<T>): Promise<T> {
    if (this.activeTransaction()) {
      return await work();
    }
    return await this.sequelize.transaction(async (transaction) => {
      await this.sequelize.query(
        "SELECT pg_advisory_xact_lock(:namespace, :key)",
        {
          replacements: {
            namespace: RBAC_LOCK_NAMESPACE,
            key: RBAC_LOCK_KEY,
          },
          transaction,
        },
      );
      return await runWithTransaction(this.sequelize, transaction, work);
    });
  }

  public async getAccountPermissions(
    userId: string,
  ): Promise<AccountPermissions | null> {
    const transaction = this.activeTransaction();
    const rows = await this.sequelize.query<AccountPermissions>(
      `
      SELECT (u."is_enabled" AND NOT u."is_deleted") AS "isActive",
        COALESCE(array_agg(DISTINCT p."name") FILTER (WHERE p."name" IS NOT NULL),
          '{}') AS "permissions"
      FROM "${this.schema}"."user" u
      LEFT JOIN "${this.schema}"."user_role" ur ON ur."user_id" = u."id"::text
      LEFT JOIN "${this.schema}"."role_permission" rp ON rp."role_id" = ur."role_id"
      LEFT JOIN "${this.schema}"."permission" p ON p."id" = rp."permission_id"
      WHERE u."id"::text = :userId
      GROUP BY u."id", u."is_enabled", u."is_deleted"
      `,
      {
        replacements: { userId },
        type: QueryTypes.SELECT,
        ...(transaction ? { transaction } : {}),
      },
    );
    return rows[0] ?? null;
  }

  public async getRolePermissions(roleId: number): Promise<string[] | null> {
    const transaction = this.activeTransaction();
    const rows = await this.sequelize.query<{ permissions: string[] }>(
      `
      SELECT COALESCE(array_agg(p."name") FILTER (WHERE p."name" IS NOT NULL),
          '{}') AS "permissions"
      FROM "${this.schema}"."role" r
      LEFT JOIN "${this.schema}"."role_permission" rp ON rp."role_id" = r."id"
      LEFT JOIN "${this.schema}"."permission" p ON p."id" = rp."permission_id"
      WHERE r."id" = :roleId
      GROUP BY r."id"
      `,
      {
        replacements: { roleId },
        type: QueryTypes.SELECT,
        ...(transaction ? { transaction } : {}),
      },
    );
    return rows[0]?.permissions ?? null;
  }

  public async getPermissionName(permissionId: number): Promise<string | null> {
    const transaction = this.activeTransaction();
    const rows = await this.sequelize.query<{ name: string }>(
      `SELECT "name" FROM "${this.schema}"."permission" WHERE "id" = :permissionId`,
      {
        replacements: { permissionId },
        type: QueryTypes.SELECT,
        ...(transaction ? { transaction } : {}),
      },
    );
    return rows[0]?.name ?? null;
  }

  public async listActiveHolders(
    permission: string,
  ): Promise<{ userId: string; roleId: number }[]> {
    const transaction = this.activeTransaction();
    return await this.sequelize.query<{ userId: string; roleId: number }>(
      `
      SELECT ur."user_id" AS "userId", ur."role_id" AS "roleId"
      FROM "${this.schema}"."user_role" ur
      JOIN "${this.schema}"."role_permission" rp ON rp."role_id" = ur."role_id"
      JOIN "${this.schema}"."permission" p
        ON p."id" = rp."permission_id" AND p."name" = :permission
      JOIN "${this.schema}"."user" u ON u."id"::text = ur."user_id"
      WHERE u."is_enabled" AND NOT u."is_deleted"
      `,
      {
        replacements: { permission },
        type: QueryTypes.SELECT,
        ...(transaction ? { transaction } : {}),
      },
    );
  }

  public async getProtectedRoles(): Promise<ProtectedRoles> {
    const transaction = this.activeTransaction();
    const rows = await this.sequelize.query<{ key: string; value: unknown }>(
      `SELECT "key", "value" FROM "${this.schema}"."configurations"
        WHERE "key" IN (:guest, :signUp)`,
      {
        replacements: PROTECTED_ROLE_KEYS,
        type: QueryTypes.SELECT,
        ...(transaction ? { transaction } : {}),
      },
    );
    const read = (key: string) => rows.find((row) => row.key === key)?.value;
    return protectedRolesOf({
      guest: read(PROTECTED_ROLE_KEYS.guest),
      signUp: read(PROTECTED_ROLE_KEYS.signUp),
    });
  }

  public async getScheduledChangeKey(changeId: number): Promise<string | null> {
    const transaction = this.activeTransaction();
    const rows = await this.sequelize.query<{ key: string }>(
      `SELECT "config_key" AS "key"
         FROM "${this.schema}"."scheduled_configuration_changes"
        WHERE "id" = :changeId`,
      {
        replacements: { changeId },
        type: QueryTypes.SELECT,
        ...(transaction ? { transaction } : {}),
      },
    );
    return rows[0]?.key ?? null;
  }
}
