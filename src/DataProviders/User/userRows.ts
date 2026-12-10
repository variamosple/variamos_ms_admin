import { col, fn, type Order, QueryTypes, where } from "sequelize";
import { CountryCode } from "#src/Domain/Countries/Entity/CountryCode.js";
import { Email } from "#src/Domain/User/Entity/Email.js";
import { User } from "#src/Domain/User/Entity/User.js";
import VARIAMOS_ORM, { DB_SCHEMA } from "#src/Infrastructure/VariamosORM.js";
import type { PermissionModel } from "../Permission/Permission.js";
import type { RoleModel } from "../Role/Role.js";
import type { UserModel } from "./User.js";

/**
 * The state of an account as stored. Unknown (NULL) reads as closed, as the
 * sign-in reads it: one rule for every reader (AUTH-15).
 */
export const storedAccountState = (
  dbUser: Pick<UserModel, "isEnabled" | "isDeleted">,
) => ({
  isEnabled: dbUser.isEnabled === true,
  isDeleted: dbUser.isDeleted === true,
});

// A living account before a deleted one that kept its address
const LIVING_FIRST: Order = [
  ["isDeleted", "ASC"],
  ["createdAt", "ASC"],
];

/**
 * Finds an account by its address, cleaned, as the unique index on
 * lower(email) reads it (EV-146 lot 1, AUTH-04, INF-15). A deleted account
 * may keep the address of a living one: the living one comes first.
 */
export const byAddress = (email: string) => ({
  where: where(fn("lower", col("email")), Email.clean(email)),
  order: LIVING_FIRST,
});

/** The user, the state of its account and its country, as stored. */
export function accountOf(dbUser: UserModel): User {
  const state = storedAccountState(dbUser);
  return (
    User.builder()
      .setId(dbUser.id)
      .setUser(dbUser.user)
      .setName(dbUser.name)
      .setEmail(dbUser.email)
      .setIsEnabled(state.isEnabled)
      .setIsDeleted(state.isDeleted)
      // A stored code that is not one never blocks the sign-in
      .setCountryCode(
        CountryCode.isValid(dbUser.countryCode) ? dbUser.countryCode : null,
      )
      .build()
  );
}

/** The account with the roles it holds and the permissions they give. */
export async function withRolesAndPermissions(user: User): Promise<User> {
  if (!user?.id) {
    return user;
  }

  const replacements = { userId: user.id };

  const roles = await VARIAMOS_ORM.query<RoleModel>(
    `
      SELECT DISTINCT r.name
      FROM ${DB_SCHEMA}.role r
      INNER JOIN ${DB_SCHEMA}.user_role ur ON r.id = ur.role_id
      WHERE ur.user_id = :userId
    `,
    {
      type: QueryTypes.SELECT,
      replacements,
    },
  ).then((res) => res.map(({ name }) => name));

  const permissions = await VARIAMOS_ORM.query<PermissionModel>(
    `
      SELECT DISTINCT p.name
      FROM ${DB_SCHEMA}.user_role ur
      INNER JOIN ${DB_SCHEMA}.role_permission rp ON ur.role_id = rp.role_id
      INNER JOIN ${DB_SCHEMA}.permission p ON p.id = rp.permission_id
      WHERE ur.user_id = :userId
    `,
    {
      type: QueryTypes.SELECT,
      replacements,
    },
  ).then((res) => res.map(({ name }) => name));

  return user.withAccess(roles, permissions);
}
