import { Op, UniqueConstraintError, type WhereOptions } from "sequelize";
import logger from "#src/common/logger.js";
import type { IAccessHierarchyRepository } from "#src/Domain/AccessControl/IAccessHierarchyRepository.js";
import type { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import { Permission } from "#src/Domain/Permission/Entity/Permission.js";
import { Role } from "#src/Domain/Role/Entity/Role.js";
import { RoleFilter } from "#src/Domain/Role/Entity/RoleFilter.js";
import type { RoleListItem } from "#src/Domain/Role/Entity/RoleListItem.js";
import type { IGuestRoleRepository } from "#src/Domain/Role/Repository/IGuestRoleRepository.js";
import type { IRoleRepository } from "#src/Domain/Role/Repository/IRoleRepository.js";
import VARIAMOS_ORM from "#src/Infrastructure/VariamosORM.js";
import { AccessHierarchyRepositoryImpl } from "../AccessControl/AccessHierarchyRepository.js";
import { likeOf } from "../likeOf.js";
import { PermissionModel } from "../Permission/Permission.js";
import {
  withNestedTransactionIfActive,
  withTransaction,
} from "../transactionOf.js";
import { UserRoleModel } from "../User/UserRole.js";
import { type RoleAttributes, RoleModel } from "./Role.js";
import { RolePermissionModel } from "./RolePermission.js";
import { listedRole } from "./roleRows.js";

// The unique index role_name_key refuses a second role of one name (0046)
const TAKEN = "A role of this name already exists.";

export class RoleRepositoryImpl
  implements IRoleRepository, IGuestRoleRepository
{
  public constructor(
    private readonly protectedRoles: Pick<
      IAccessHierarchyRepository,
      "getProtectedRoles"
    > = new AccessHierarchyRepositoryImpl(),
  ) {}

  public async queryRoles(
    request: RequestModel<RoleFilter>,
  ): Promise<ResponseModel<RoleListItem[]>> {
    const response = new ResponseModel<RoleListItem[]>(request.transactionId);

    try {
      const { data: filter = new RoleFilter() } = request;

      const where: WhereOptions<RoleAttributes> = {};

      if (filter.name) {
        where.name = { [Op.iLike]: likeOf(filter.name) };
      }

      // Counted with the conditions of the list: an empty name filters
      // nothing in both (EV-94 V3c)
      response.totalCount = await RoleModel.count({ where });

      const pageSize = filter.pageSize ?? 10;
      const pageNumber = filter.pageNumber ?? 1;

      response.data = await RoleModel.findAll({
        where,
        limit: pageSize,
        offset: (pageNumber - 1) * pageSize,
        order: [
          [filter.sortBy, filter.sortOrder.toUpperCase()],
          ["id", "ASC"],
        ],
      }).then((res) => res.map(listedRole));
    } catch (error) {
      logger.err("Error in getRoles:");
      logger.err(error);
      response.withError(
        DomainErrorCodes.SYSTEM_ERROR,
        "Internal server error",
      );
    }

    return response;
  }

  public async createRole(
    request: RequestModel<Role>,
  ): Promise<ResponseModel<Role>> {
    const response = new ResponseModel<Role>(request.transactionId);

    try {
      const { data } = request;
      if (!data) {
        return response.withError(
          DomainErrorCodes.INVALID_INPUT,
          "Role data is required.",
        );
      }

      const newRole = await RoleModel.create({
        name: data.name,
      });

      response.data = new Role(newRole.id, newRole.name);
    } catch (error) {
      if (error instanceof UniqueConstraintError) {
        return response.withError(DomainErrorCodes.DUPLICATE_ENTITY, TAKEN);
      }
      logger.err("Error in createRole:");
      logger.err(error);
      response.withError(
        DomainErrorCodes.SYSTEM_ERROR,
        "Internal server error",
      );
    }

    return response;
  }

  public async deleteRole(
    request: RequestModel<string>,
  ): Promise<ResponseModel<void>> {
    const response = new ResponseModel<void>(request.transactionId);

    try {
      const { data: id } = request;
      if (!id) {
        return response.withError(
          DomainErrorCodes.INVALID_INPUT,
          "Role ID is required.",
        );
      }

      const numericId = Number(id);

      // AUTH-13: all or nothing, so that a failure never leaves a role
      // without its accounts and permissions
      const deleted = await withTransaction(
        VARIAMOS_ORM,
        async (transaction) => {
          await UserRoleModel.destroy({
            where: { roleId: numericId },
            transaction,
          });
          await RolePermissionModel.destroy({
            where: { roleId: numericId },
            transaction,
          });
          return RoleModel.destroy({ where: { id: numericId }, transaction });
        },
      );
      if (deleted === 0) {
        return response.withError(
          DomainErrorCodes.ENTITY_NOT_FOUND,
          "This role does not exist.",
        );
      }
    } catch (error) {
      logger.err("Error in deleteRole:");
      logger.err(error);
      response.withError(
        DomainErrorCodes.SYSTEM_ERROR,
        "Internal server error",
      );
    }

    return response;
  }

  public async queryById(
    request: RequestModel<string>,
  ): Promise<ResponseModel<RoleListItem>> {
    const response = new ResponseModel<RoleListItem>(request.transactionId);

    try {
      const { data } = request;
      if (!data) {
        return response.withError(
          DomainErrorCodes.INVALID_INPUT,
          "Role ID is required.",
        );
      }

      const found = await RoleModel.findOne({
        where: { id: Number(data) },
      });
      // Read as the list reads it, so that a role listed can be opened and
      // renamed
      response.data = found ? listedRole(found) : null;
    } catch (error) {
      logger.err("Error in queryById:");
      logger.err(error);
      response.withError(
        DomainErrorCodes.SYSTEM_ERROR,
        "Internal server error",
      );
    }

    return response;
  }

  public async updateRole(
    request: RequestModel<Role>,
  ): Promise<ResponseModel<Role>> {
    const response = new ResponseModel<Role>(request.transactionId);

    try {
      const { data } = request;
      if (!data || data.id === undefined || data.id === null) {
        return response.withError(
          DomainErrorCodes.INVALID_INPUT,
          "Role data with ID is required.",
        );
      }

      const id = data.id;
      const [changed] = await withNestedTransactionIfActive(
        VARIAMOS_ORM,
        (transaction) =>
          RoleModel.update(
            {
              name: data.name,
            },
            { where: { id }, ...(transaction ? { transaction } : {}) },
          ),
      );
      // A role that no row matches is not found, never a success to journal
      if (changed === 0) {
        return response.withError(
          DomainErrorCodes.ENTITY_NOT_FOUND,
          "This role does not exist.",
        );
      }

      response.data = data;
    } catch (error) {
      if (error instanceof UniqueConstraintError) {
        return response.withError(DomainErrorCodes.DUPLICATE_ENTITY, TAKEN);
      }
      logger.err("Error in updateRole:");
      logger.err(error);
      response.withError(
        DomainErrorCodes.SYSTEM_ERROR,
        "Internal server error",
      );
    }

    return response;
  }

  public async queryGuestRole(
    request: RequestModel<void>,
  ): Promise<ResponseModel<Role>> {
    const response = new ResponseModel<Role>(request.transactionId);

    try {
      // Named by its id in the configuration, not by its name: a role renamed
      // "Guest" would hand its permissions to every visitor (AUTH-05)
      const { guestRoleId } = await this.protectedRoles.getProtectedRoles();
      if (guestRoleId === null) return response;
      response.data = await RoleModel.findOne({
        where: { id: guestRoleId },
        include: [
          {
            model: PermissionModel,
            as: "permissions",
            attributes: ["id", "name"],
            through: { attributes: [] },
          },
        ],
        attributes: ["id", "name"],
      }).then((role) => {
        if (!role) {
          return null;
        }
        const { id: roleId, name: roleName, permissions = [] } = role;

        return new Role(
          roleId,
          roleName,
          permissions.map(({ id, name }) => new Permission(id, name)),
        );
      });
    } catch (error) {
      logger.err("Error in queryGuestRole:");
      logger.err(error);
      response.withError(
        DomainErrorCodes.SYSTEM_ERROR,
        "Internal server error",
      );
    }

    return response;
  }
}
