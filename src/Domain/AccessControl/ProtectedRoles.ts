/**
 * The configuration keys that name the roles every visitor or new account
 * receives (EV-144 lot 2, AUTH-05, AUTH-21). Migration 0035 writes them,
 * read-only: naming an administration role there would hand its permissions
 * to anyone who opens the site.
 */
export const PROTECTED_ROLE_KEYS = {
  /** The role of a visitor who is not signed in; 0 when there is none. */
  guest: "security.roles.guest_role_id",
  /** The roles the sign-up trigger gives each new account. */
  signUp: "security.roles.sign_up_role_ids",
} as const;

/** The roles given to guests and new accounts. */
export interface ProtectedRoles {
  guestRoleId: number | null;
  signUpRoleIds: number[];
}

const isRoleId = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

/** Reads the values of the keys; a value that is not a role id is left out. */
export function protectedRolesOf(values: {
  guest: unknown;
  signUp: unknown;
}): ProtectedRoles {
  return {
    guestRoleId: isRoleId(values.guest) ? values.guest : null,
    signUpRoleIds: Array.isArray(values.signUp)
      ? values.signUp.filter(isRoleId)
      : [],
  };
}

export const isProtectedRole = (roles: ProtectedRoles, roleId: number) =>
  roles.guestRoleId === roleId || roles.signUpRoleIds.includes(roleId);

/**
 * The settings of the security category: lockout, passwords, second factor,
 * alerts and protected roles (AUTH-22). Only the top changes them.
 */
export const isSecuritySetting = (key: string) => key.startsWith("security.");
