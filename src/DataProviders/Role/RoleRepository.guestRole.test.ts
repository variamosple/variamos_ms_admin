import { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import { Permission } from "#src/Domain/Permission/Entity/Permission.js";
import { Role } from "#src/Domain/Role/Entity/Role.js";
import { PermissionModel } from "../Permission/Permission.js";
import { RoleModel } from "./Role.js";
import { RoleRepositoryImpl } from "./RoleRepository.js";

vi.mock("#src/common/logger.js");

const guestRole = () => {
  const role = RoleModel.build({ id: 6, name: "Visitor" });
  role.permissions = [
    PermissionModel.build({ id: 3, name: "languages::query" }),
  ];
  return role;
};

// EV-144 lot 2 (AUTH-05): the guest role was the one named "guest"; a role
// renamed so handed its permissions to every visitor
describe("RoleRepositoryImpl.queryGuestRole", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("reads the role the configuration names, whatever its name", async () => {
    const findOne = vi
      .spyOn(RoleModel, "findOne")
      .mockResolvedValue(guestRole());
    const repository = new RoleRepositoryImpl({
      getProtectedRoles: async () => ({ guestRoleId: 6, signUpRoleIds: [2] }),
    });

    const response = await repository.queryGuestRole(new RequestModel("tx-1"));

    expect(findOne).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 6 } }),
    );
    expect(response.data).toEqual(
      new Role(6, "Visitor", [new Permission(3, "languages::query")]),
    );
  });

  it("gives no role when the configuration names none", async () => {
    const findOne = vi.spyOn(RoleModel, "findOne");
    const repository = new RoleRepositoryImpl({
      getProtectedRoles: async () => ({ guestRoleId: null, signUpRoleIds: [] }),
    });

    const response = await repository.queryGuestRole(new RequestModel("tx-1"));

    expect(findOne).not.toHaveBeenCalled();
    expect(response.errorCode).toBeUndefined();
    expect(response.data).toBeUndefined();
  });

  it("answers a failure to read the configuration as an error", async () => {
    const repository = new RoleRepositoryImpl({
      getProtectedRoles: async () => {
        throw new Error("database down");
      },
    });

    const response = await repository.queryGuestRole(new RequestModel("tx-1"));

    expect(response.errorCode).toBe(DomainErrorCodes.SYSTEM_ERROR);
  });
});
