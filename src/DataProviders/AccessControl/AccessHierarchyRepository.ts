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

// The account id is compared as text: user.id is text in production, and
// casting the id given to uuid failed there (operator text = uuid). The
// routes give account ids in lower case (routeIds.ts), so that the guard
// finds the same account as the operation (AUTH-02)
export class AccessHierarchyRepositoryImpl
  implements IAccessHierarchyRepository
{
  public constructor(
    private readonly sequelize: Sequelize = VARIAMOS_ORM,
    private readonly schema: string = DB_SCHEMA,
  ) {}

  public async getAccountPermissions(
    userId: string,
  ): Promise<AccountPermissions | null> {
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
      { replacements: { userId }, type: QueryTypes.SELECT },
    );
    return rows[0] ?? null;
  }

  public async getRolePermissions(roleId: number): Promise<string[] | null> {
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
      { replacements: { roleId }, type: QueryTypes.SELECT },
    );
    return rows[0]?.permissions ?? null;
  }

  public async getPermissionName(permissionId: number): Promise<string | null> {
    const rows = await this.sequelize.query<{ name: string }>(
      `SELECT "name" FROM "${this.schema}"."permission" WHERE "id" = :permissionId`,
      { replacements: { permissionId }, type: QueryTypes.SELECT },
    );
    return rows[0]?.name ?? null;
  }

  public async listActiveHolders(
    permission: string,
  ): Promise<{ userId: string; roleId: number }[]> {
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
      { replacements: { permission }, type: QueryTypes.SELECT },
    );
  }

  public async getProtectedRoles(): Promise<ProtectedRoles> {
    const rows = await this.sequelize.query<{ key: string; value: unknown }>(
      `SELECT "key", "value" FROM "${this.schema}"."configurations"
        WHERE "key" IN (:guest, :signUp)`,
      { replacements: PROTECTED_ROLE_KEYS, type: QueryTypes.SELECT },
    );
    const read = (key: string) => rows.find((row) => row.key === key)?.value;
    return protectedRolesOf({
      guest: read(PROTECTED_ROLE_KEYS.guest),
      signUp: read(PROTECTED_ROLE_KEYS.signUp),
    });
  }

  public async getScheduledChangeKey(changeId: number): Promise<string | null> {
    const rows = await this.sequelize.query<{ key: string }>(
      `SELECT "config_key" AS "key"
         FROM "${this.schema}"."scheduled_configuration_changes"
        WHERE "id" = :changeId`,
      { replacements: { changeId }, type: QueryTypes.SELECT },
    );
    return rows[0]?.key ?? null;
  }
}
