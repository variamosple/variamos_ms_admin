import { Op, UniqueConstraintError, type WhereOptions } from "sequelize";
import logger from "#src/common/logger.js";
import type { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import { Permission } from "#src/Domain/Permission/Entity/Permission.js";
import { PermissionFilter } from "#src/Domain/Permission/Entity/PermissionFilter.js";
import type { IPermissionRepository } from "#src/Domain/Permission/Repository/IPermissionRepository.js";
import VARIAMOS_ORM from "#src/Infrastructure/VariamosORM.js";
import { likeOf } from "../likeOf.js";
import { RolePermissionModel } from "../Role/RolePermission.js";
import {
  transactionOf,
  withNestedTransactionIfActive,
  withTransaction,
} from "../transactionOf.js";
import { type PermissionAttributes, PermissionModel } from "./Permission.js";

const TAKEN = "A permission of this name already exists.";

export class PermissionRepositoryImpl implements IPermissionRepository {
  async queryPermissions(
    request: RequestModel<PermissionFilter>,
  ): Promise<ResponseModel<Permission[]>> {
    const response = new ResponseModel<Permission[]>(request.transactionId);

    try {
      const { data: filter = new PermissionFilter() } = request;

      // A part of the name, or the exact id
      let where: WhereOptions<PermissionAttributes> = {};
      if (filter.name) {
        const byName: WhereOptions<PermissionAttributes> = {
          name: { [Op.iLike]: likeOf(filter.name) },
        };
        const id = Number(filter.name);
        where =
          /^\d+$/.test(filter.name) && Number.isSafeInteger(id)
            ? { [Op.or]: [byName, { id }] }
            : byName;
      }

      // Counted with the conditions of the list: an empty name filters
      // nothing, and "07" finds the id 7, in both (EV-94 V3c)
      response.totalCount = await PermissionModel.count({ where });

      const pageSize = filter.pageSize ?? 10;
      const pageNumber = filter.pageNumber ?? 1;
      const offset = (pageNumber - 1) * pageSize;

      response.data = await PermissionModel.findAll({
        where,
        limit: pageSize,
        offset,
        order: [
          [filter.sortBy, filter.sortOrder.toUpperCase()],
          ["id", "ASC"],
        ],
      }).then((permissions) =>
        permissions.map(({ id, name }) => new Permission(id, name)),
      );
    } catch (error) {
      logger.err("Error in queryPermissions:");
      logger.err(error);
      response.withError(
        DomainErrorCodes.SYSTEM_ERROR,
        "Internal server error",
      );
    }

    return response;
  }

  async createPermission(
    request: RequestModel<Permission>,
  ): Promise<ResponseModel<Permission>> {
    const response = new ResponseModel<Permission>(request.transactionId);

    try {
      const { data } = request;

      if (!data) {
        response.withError(
          DomainErrorCodes.INVALID_INPUT,
          "Permission data is required.",
        );
        return response;
      }

      if (await this.isTaken(data.name)) {
        return response.withError(DomainErrorCodes.DUPLICATE_ENTITY, TAKEN);
      }

      const newPermission = await PermissionModel.create({
        name: data.name,
      });

      response.data = new Permission(newPermission.id, newPermission.name);
    } catch (error) {
      // Taken meanwhile by a simultaneous request: permission_name_key (0046)
      if (error instanceof UniqueConstraintError) {
        return response.withError(DomainErrorCodes.DUPLICATE_ENTITY, TAKEN);
      }
      logger.err("Error in createPermission:");
      logger.err(error);
      response.withError(
        DomainErrorCodes.SYSTEM_ERROR,
        "Internal server error",
      );
    }

    return response;
  }

  async deletePermission(
    request: RequestModel<number>,
  ): Promise<ResponseModel<void>> {
    const response = new ResponseModel<void>(request.transactionId);

    try {
      const { data: id } = request;

      // AUTH-13: all or nothing
      const deleted = await withTransaction(
        VARIAMOS_ORM,
        async (transaction) => {
          await RolePermissionModel.destroy({
            where: { permissionId: id },
            transaction,
          });
          return PermissionModel.destroy({ where: { id }, transaction });
        },
      );
      if (deleted === 0) {
        return response.withError(
          DomainErrorCodes.ENTITY_NOT_FOUND,
          "This permission does not exist.",
        );
      }
    } catch (error) {
      logger.err("Error in deletePermission:");
      logger.err(error);
      response.withError(
        DomainErrorCodes.SYSTEM_ERROR,
        "Internal server error",
      );
    }

    return response;
  }

  async queryById(
    request: RequestModel<number>,
  ): Promise<ResponseModel<Permission>> {
    const response = new ResponseModel<Permission>(request.transactionId);

    try {
      const { data } = request;

      response.data = await PermissionModel.findOne({
        where: { id: data },
      }).then((permission) =>
        permission ? new Permission(permission.id, permission.name) : undefined,
      );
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

  async updatePermission(
    request: RequestModel<Permission>,
  ): Promise<ResponseModel<Permission>> {
    const response = new ResponseModel<Permission>(request.transactionId);

    try {
      const { data } = request;

      if (!data || data.id === undefined || data.id === null) {
        response.withError(
          DomainErrorCodes.INVALID_INPUT,
          "Permission data and ID are required.",
        );
        return response;
      }

      if (await this.isTaken(data.name, data.id)) {
        return response.withError(DomainErrorCodes.DUPLICATE_ENTITY, TAKEN);
      }

      const id = data.id;
      const [changed] = await withNestedTransactionIfActive(
        VARIAMOS_ORM,
        (transaction) =>
          PermissionModel.update(
            { name: data.name },
            { where: { id }, ...(transaction ? { transaction } : {}) },
          ),
      );
      if (changed === 0) {
        return response.withError(
          DomainErrorCodes.ENTITY_NOT_FOUND,
          "This permission does not exist.",
        );
      }

      response.data = data;
    } catch (error) {
      if (error instanceof UniqueConstraintError) {
        return response.withError(DomainErrorCodes.DUPLICATE_ENTITY, TAKEN);
      }
      logger.err("Error in updatePermission:");
      logger.err(error);
      response.withError(
        DomainErrorCodes.SYSTEM_ERROR,
        "Internal server error",
      );
    }

    return response;
  }

  // Roles and accounts are checked by permission names: two permissions of
  // one name would be one for the hierarchy (AUTH-03, ADM-N24)
  private async isTaken(name: string, id?: number | null): Promise<boolean> {
    const transaction = transactionOf(undefined, VARIAMOS_ORM);
    const other = await PermissionModel.findOne({
      where: id ? { name, id: { [Op.ne]: id } } : { name },
      attributes: ["id"],
      ...(transaction ? { transaction } : {}),
    });
    return other !== null;
  }
}
