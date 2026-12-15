import { Op } from "sequelize";
import type {
  RecipientAccount,
  RecipientPage,
  RecipientRole,
  RecipientSearch,
} from "#src/Domain/Notification/Entity/RecipientChoice.js";
import type {
  DirectoryPage,
  INotificationRecipientDirectory,
} from "#src/Domain/Notification/INotificationRecipientDirectory.js";
import { likeOf } from "../likeOf.js";
import { RoleModel } from "../Role/Role.js";
import { UserModel } from "../User/User.js";
// Declares the accounts of a role ("users"), whatever was loaded before
import "../User/UserRole.js";

const rowsOf = ({ pageNumber, pageSize }: RecipientPage) => ({
  limit: pageSize,
  offset: (pageNumber - 1) * pageSize,
});

export class NotificationRecipientDirectory
  implements INotificationRecipientDirectory
{
  public async activeUserIds(): Promise<string[]> {
    const users = await UserModel.findAll({
      attributes: ["id"],
      where: { isDeleted: false, isEnabled: true },
    });
    return users.flatMap((u) => (u.id ? [u.id] : []));
  }

  public async activeUserIdsWithRoles(roles: string[]): Promise<string[]> {
    const rolesData = await RoleModel.findAll({
      where: { name: roles },
      include: [
        {
          model: UserModel,
          as: "users",
          attributes: ["id"],
          where: { isDeleted: false, isEnabled: true },
          through: { attributes: [] },
        },
      ],
    });
    const ids = rolesData.flatMap(
      (r) => r.users?.flatMap((u) => (u.id ? [u.id] : [])) ?? [],
    );
    return Array.from(new Set(ids));
  }

  public async searchActiveUsers(
    query: RecipientSearch,
  ): Promise<DirectoryPage<RecipientAccount>> {
    const { search } = query;
    const { rows, count } = await UserModel.findAndCountAll({
      attributes: ["id", "name", "user", "email"],
      where: {
        isDeleted: false,
        isEnabled: true,
        ...(search && {
          [Op.or]: [
            { name: { [Op.iLike]: likeOf(search) } },
            { user: { [Op.iLike]: likeOf(search) } },
          ],
        }),
      },
      order: [
        ["name", "ASC"],
        ["id", "ASC"],
      ],
      ...rowsOf(query),
    });
    return {
      rows: rows.flatMap((u) =>
        u.id ? [{ id: u.id, name: u.name, user: u.user, email: u.email }] : [],
      ),
      total: count,
    };
  }

  public async roles(
    page: RecipientPage,
  ): Promise<DirectoryPage<RecipientRole>> {
    const { rows, count } = await RoleModel.findAndCountAll({
      attributes: ["id", "name"],
      order: [
        ["name", "ASC"],
        ["id", "ASC"],
      ],
      ...rowsOf(page),
    });
    return {
      rows: rows.flatMap((r) =>
        r.id === undefined ? [] : [{ id: r.id, name: r.name }],
      ),
      total: count,
    };
  }

  public async activeUserIdsAmong(ids: string[]): Promise<string[]> {
    if (ids.length === 0) return [];
    const users = await UserModel.findAll({
      attributes: ["id"],
      where: { id: [...new Set(ids)], isDeleted: false, isEnabled: true },
    });
    return users.flatMap((u) => (u.id ? [u.id] : []));
  }
}
