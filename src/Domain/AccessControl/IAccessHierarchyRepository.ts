import type { ProtectedRoles } from "./ProtectedRoles.js";

export interface AccountPermissions {
  /** Enabled and not deleted. */
  isActive: boolean;
  /** Union of the permissions of all the account's roles. */
  permissions: string[];
}

export interface IAccessHierarchyRepository {
  /** Null when the account does not exist. */
  getAccountPermissions(userId: string): Promise<AccountPermissions | null>;
  /** Null when the role does not exist. */
  getRolePermissions(roleId: number): Promise<string[] | null>;
  getPermissionName(permissionId: number): Promise<string | null>;
  /** Active accounts holding the permission, with the role that grants it. */
  listActiveHolders(
    permission: string,
  ): Promise<{ userId: string; roleId: number }[]>;
  /** The roles given to guests and new accounts (configuration). */
  getProtectedRoles(): Promise<ProtectedRoles>;
  /** The key of a planned setting change; null when it does not exist. */
  getScheduledChangeKey(changeId: number): Promise<string | null>;
  /**
   * Serializes an access check and its mutation inside one database
   * transaction holding an exclusive advisory lock.
   */
  inLock?<T>(work: () => Promise<T>): Promise<T>;
}
