import type { Transaction } from "sequelize";
import { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import VARIAMOS_ORM from "#src/Infrastructure/VariamosORM.js";
import { PermissionModel } from "../Permission/Permission.js";
import { PermissionRepositoryImpl } from "../Permission/PermissionRepository.js";
import { UserRoleModel } from "../User/UserRole.js";
import { RoleModel } from "./Role.js";
import { RolePermissionModel } from "./RolePermission.js";
import { RoleRepositoryImpl } from "./RoleRepository.js";

vi.mock("#src/common/logger.js");

const TRANSACTION = { id: "tx" } as unknown as Transaction;
const inTransaction = { transaction: TRANSACTION };

/** Runs the work as Sequelize does, with one transaction for all of it. */
function spyTransaction() {
  return vi
    .spyOn(VARIAMOS_ORM, "transaction")
    .mockImplementation((async (work: (t: Transaction) => unknown) =>
      work(TRANSACTION)) as never);
}

// EV-144 lot 3 (AUTH-13, FEB-08): the deletes ran one after the other, so
// a failure in the middle left a role without its accounts and permissions
describe("role and permission deletes", () => {
  const protectedRoles = {
    getProtectedRoles: async () => ({ guestRoleId: null, signUpRoleIds: [] }),
  };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("deleteRole", () => {
    const repository = new RoleRepositoryImpl(protectedRoles);

    it("deletes the accounts, permissions and role in one transaction", async () => {
      const transaction = spyTransaction();
      const users = vi.spyOn(UserRoleModel, "destroy").mockResolvedValue(2);
      const permissions = vi
        .spyOn(RolePermissionModel, "destroy")
        .mockResolvedValue(3);
      const role = vi.spyOn(RoleModel, "destroy").mockResolvedValue(1);

      const response = await repository.deleteRole(new RequestModel("t", "8"));

      expect(response.errorCode).toBeUndefined();
      expect(transaction).toHaveBeenCalledTimes(1);
      expect(users).toHaveBeenCalledWith({
        where: { roleId: 8 },
        ...inTransaction,
      });
      expect(permissions).toHaveBeenCalledWith({
        where: { roleId: 8 },
        ...inTransaction,
      });
      expect(role).toHaveBeenCalledWith({ where: { id: 8 }, ...inTransaction });
    });

    it("answers 500 when a delete fails, the transaction undoing the rest", async () => {
      spyTransaction();
      vi.spyOn(UserRoleModel, "destroy").mockResolvedValue(2);
      vi.spyOn(RolePermissionModel, "destroy").mockRejectedValue(
        new Error("database down"),
      );
      const role = vi.spyOn(RoleModel, "destroy");

      const response = await repository.deleteRole(new RequestModel("t", "8"));

      expect(response.errorCode).toBe(DomainErrorCodes.SYSTEM_ERROR);
      expect(role).not.toHaveBeenCalled();
    });

    it("answers 404 when the role does not exist", async () => {
      spyTransaction();
      vi.spyOn(UserRoleModel, "destroy").mockResolvedValue(0);
      vi.spyOn(RolePermissionModel, "destroy").mockResolvedValue(0);
      vi.spyOn(RoleModel, "destroy").mockResolvedValue(0);

      const response = await repository.deleteRole(new RequestModel("t", "8"));

      expect(response).toMatchObject({
        errorCode: DomainErrorCodes.ENTITY_NOT_FOUND,
        message: "This role does not exist.",
      });
    });
  });

  describe("deletePermission", () => {
    const repository = new PermissionRepositoryImpl();

    it("deletes the grants and the permission in one transaction", async () => {
      const transaction = spyTransaction();
      const grants = vi
        .spyOn(RolePermissionModel, "destroy")
        .mockResolvedValue(4);
      const permission = vi
        .spyOn(PermissionModel, "destroy")
        .mockResolvedValue(1);

      const response = await repository.deletePermission(
        new RequestModel("t", 5),
      );

      expect(response.errorCode).toBeUndefined();
      expect(transaction).toHaveBeenCalledTimes(1);
      expect(grants).toHaveBeenCalledWith({
        where: { permissionId: 5 },
        ...inTransaction,
      });
      expect(permission).toHaveBeenCalledWith({
        where: { id: 5 },
        ...inTransaction,
      });
    });

    it("answers 404 when the permission does not exist", async () => {
      spyTransaction();
      vi.spyOn(RolePermissionModel, "destroy").mockResolvedValue(0);
      vi.spyOn(PermissionModel, "destroy").mockResolvedValue(0);

      const response = await repository.deletePermission(
        new RequestModel("t", 5),
      );

      expect(response).toMatchObject({
        errorCode: DomainErrorCodes.ENTITY_NOT_FOUND,
        message: "This permission does not exist.",
      });
    });
  });
});
