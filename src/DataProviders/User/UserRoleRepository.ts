import { ForeignKeyConstraintError, QueryTypes } from "sequelize";
import logger from "#src/common/logger.js";
import type { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import { Permission } from "#src/Domain/Permission/Entity/Permission.js";
import type {
  RoleDetailsItem,
  RoleListItem,
} from "#src/Domain/Role/Entity/RoleListItem.js";
import { UserRole } from "#src/Domain/User/Entity/UserRole.js";
import type { UserRoleFilter } from "#src/Domain/User/Entity/UserRoleFilter.js";
import type { IUserRoleRepository } from "#src/Domain/User/Repository/IUserRoleRepository.js";
import VARIAMOS_ORM, { DB_SCHEMA } from "#src/Infrastructure/VariamosORM.js";
import { BaseRepository } from "../BaseRepository.js";
import { PermissionModel } from "../Permission/Permission.js";
import { RoleModel } from "../Role/Role.js";
// Declares the "permissions" of a role, which queryUserRolesDetails reads:
// without it, this file worked only when another one had loaded it
import "../Role/RolePermission.js";
import { listedRole } from "../Role/roleRows.js";
import {
  transactionOf,
  withNestedTransactionIfActive,
} from "../transactionOf.js";
import { UserModel } from "./User.js";
import { UserRoleModel } from "./UserRole.js";

export class UserRoleRepositoryImpl
  extends BaseRepository
  implements IUserRoleRepository
{
  public async queryUserRoles(
    request: RequestModel<UserRoleFilter>,
  ): Promise<ResponseModel<RoleListItem[]>> {
    const response = new ResponseModel<RoleListItem[]>(request.transactionId);

    try {
      const { data: filter } = request;

      const pageNumber = filter?.pageNumber ?? 1;
      const pageSize = filter?.pageSize ?? 10;

      const replacements = super.initializeReplacements({
        userId: filter?.userId,
        limit: pageSize,
        offset: (pageNumber - 1) * pageSize,
      });

      response.totalCount = await VARIAMOS_ORM.query<{
        count?: string | number;
      }>(
        `
            SELECT COUNT(1)
            FROM ${DB_SCHEMA}.role r
            INNER JOIN ${DB_SCHEMA}.user_role ur ON (r.id = ur.role_id)
            WHERE ur.user_id = :userId;   
        `,
        { type: QueryTypes.SELECT, replacements },
      ).then((result) => {
        const countObj = result[0];
        return countObj ? Number(countObj.count) : 0;
      });

      response.data = await VARIAMOS_ORM.query<RoleModel>(
        `
        SELECT r.*
        FROM ${DB_SCHEMA}.role r
        INNER JOIN ${DB_SCHEMA}.user_role ur ON r.id = ur.role_id
        WHERE ur.user_id = :userId
        ORDER BY r.name ASC, r.id ASC
        LIMIT :limit OFFSET :offset;
      `,
        {
          type: QueryTypes.SELECT,
          replacements,
        },
      ).then((res) => res.map(listedRole));
    } catch (error) {
      logger.err("Error in queryUserRoles:");
      logger.err(error);
      response.withError(
        DomainErrorCodes.SYSTEM_ERROR,
        "Internal server error",
      );
    }

    return response;
  }

  public async queryUserRolesDetails(
    request: RequestModel<UserRoleFilter>,
  ): Promise<ResponseModel<RoleDetailsItem[]>> {
    const response = new ResponseModel<RoleDetailsItem[]>(
      request.transactionId,
    );

    try {
      const { data: filter } = request;

      response.data = await RoleModel.findAll({
        include: [
          {
            model: UserModel,
            as: "users",
            where: { id: filter?.userId },
            attributes: [],
            through: { attributes: [] },
          },
          {
            model: PermissionModel,
            as: "permissions",
            attributes: ["id", "name"],
            through: { attributes: [] },
          },
        ],
        attributes: ["id", "name"],
        order: [
          ["name", "ASC"],
          ["id", "ASC"],
        ],
      }).then((roles) =>
        // As the list of the roles: a name outside the rule is flagged and
        // logged, never a 500 for all the roles of the account (ADR-0151)
        roles.map((role) => ({
          ...listedRole(role),
          permissions: (role.permissions ?? []).map(
            ({ id, name }) => new Permission(id, name),
          ),
        })),
      );
    } catch (error) {
      logger.err("Error in queryUserRolesDetails:");
      logger.err(error);
      response.withError(
        DomainErrorCodes.SYSTEM_ERROR,
        "Internal server error",
      );
    }

    return response;
  }

  public async createUserRole(
    request: RequestModel<UserRole>,
  ): Promise<ResponseModel<UserRole>> {
    const response = new ResponseModel<UserRole>(request.transactionId);

    try {
      const { data } = request;
      if (!data) {
        return response.withError(
          DomainErrorCodes.INVALID_INPUT,
          "UserRole data is required.",
        );
      }

      const userId = data.userId;
      const roleId = data.roleId;
      if (!userId || !roleId) {
        return response.withError(
          DomainErrorCodes.INVALID_INPUT,
          "userId and roleId are required.",
        );
      }

      // ON CONFLICT DO NOTHING: a role held already, or given meanwhile by a
      // simultaneous request, is a success, never a second row nor a 500
      await withNestedTransactionIfActive(VARIAMOS_ORM, (transaction) =>
        UserRoleModel.bulkCreate([{ userId, roleId }], {
          ignoreDuplicates: true,
          ...(transaction ? { transaction } : {}),
        }),
      );
      response.data = new UserRole(userId, roleId);
    } catch (error) {
      if (error instanceof ForeignKeyConstraintError) {
        return response.withError(
          DomainErrorCodes.ENTITY_NOT_FOUND,
          "This account or this role does not exist.",
        );
      }
      logger.err("Error in createUserRole:");
      logger.err(error);
      response.withError(
        DomainErrorCodes.SYSTEM_ERROR,
        "Internal server error",
      );
    }

    return response;
  }

  public async deleteUserRole(
    request: RequestModel<UserRole>,
  ): Promise<ResponseModel<void>> {
    const response = new ResponseModel<void>(request.transactionId);

    try {
      const { data } = request;
      if (!data) {
        return response.withError(
          DomainErrorCodes.INVALID_INPUT,
          "UserRole data is required.",
        );
      }

      const userId = data.userId;
      const roleId = data.roleId;
      if (!userId || !roleId) {
        return response.withError(
          DomainErrorCodes.INVALID_INPUT,
          "userId and roleId are required.",
        );
      }

      const transaction = transactionOf(undefined, VARIAMOS_ORM);
      await UserRoleModel.destroy({
        where: { userId, roleId },
        ...(transaction ? { transaction } : {}),
      });
    } catch (error) {
      logger.err("Error in deleteUserRole:");
      logger.err(error);
      response.withError(
        DomainErrorCodes.SYSTEM_ERROR,
        "Internal server error",
      );
    }

    return response;
  }
}
