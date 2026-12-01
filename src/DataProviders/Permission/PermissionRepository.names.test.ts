import { Op } from "sequelize";
import { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import { Permission } from "#src/Domain/Permission/Entity/Permission.js";
import { PermissionModel } from "./Permission.js";
import { PermissionRepositoryImpl } from "./PermissionRepository.js";

vi.mock("#src/common/logger.js");

const taken = () => PermissionModel.build({ id: 5, name: "users::query" });

// EV-144 lot 2 (AUTH-03, ADM-N24): the hierarchy compares names, so two
// permissions of one name would be one; a rename to a taken name is refused
describe("PermissionRepositoryImpl names", () => {
  const repository = new PermissionRepositoryImpl();

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("refuses to create a permission whose name is taken", async () => {
    const findOne = vi
      .spyOn(PermissionModel, "findOne")
      .mockResolvedValue(taken());
    const create = vi.spyOn(PermissionModel, "create");

    const response = await repository.createPermission(
      new RequestModel("tx-1", new Permission(null, "users::query")),
    );

    expect(response).toMatchObject({
      errorCode: DomainErrorCodes.DUPLICATE_ENTITY,
      message: "A permission of this name already exists.",
    });
    expect(findOne).toHaveBeenCalledWith({
      where: { name: "users::query" },
      attributes: ["id"],
    });
    expect(create).not.toHaveBeenCalled();
  });

  it("creates a permission whose name is free", async () => {
    vi.spyOn(PermissionModel, "findOne").mockResolvedValue(null);
    vi.spyOn(PermissionModel, "create").mockResolvedValue(
      PermissionModel.build({ id: 9, name: "users::query" }),
    );

    const response = await repository.createPermission(
      new RequestModel("tx-1", new Permission(null, "users::query")),
    );

    expect(response.errorCode).toBeUndefined();
    expect(response.data).toEqual(new Permission(9, "users::query"));
  });

  it("refuses to rename a permission to the name of another one", async () => {
    const findOne = vi
      .spyOn(PermissionModel, "findOne")
      .mockResolvedValue(taken());
    const update = vi.spyOn(PermissionModel, "update");

    const response = await repository.updatePermission(
      new RequestModel("tx-1", new Permission(7, "users::query")),
    );

    expect(response.errorCode).toBe(DomainErrorCodes.DUPLICATE_ENTITY);
    expect(findOne).toHaveBeenCalledWith({
      where: { name: "users::query", id: { [Op.ne]: 7 } },
      attributes: ["id"],
    });
    expect(update).not.toHaveBeenCalled();
  });

  it("renames a permission to a free name, or to its own", async () => {
    vi.spyOn(PermissionModel, "findOne").mockResolvedValue(null);
    const update = vi.spyOn(PermissionModel, "update").mockResolvedValue([1]);

    const response = await repository.updatePermission(
      new RequestModel("tx-1", new Permission(7, "users::query")),
    );

    expect(response.errorCode).toBeUndefined();
    expect(update).toHaveBeenCalledWith(
      { name: "users::query" },
      { where: { id: 7 } },
    );
  });

  it("answers ENTITY_NOT_FOUND when no permission is renamed", async () => {
    vi.spyOn(PermissionModel, "findOne").mockResolvedValue(null);
    vi.spyOn(PermissionModel, "update").mockResolvedValue([0]);

    const response = await repository.updatePermission(
      new RequestModel("tx-1", new Permission(7, "users::query")),
    );

    expect(response).toMatchObject({
      errorCode: DomainErrorCodes.ENTITY_NOT_FOUND,
      message: "This permission does not exist.",
    });
  });
});
