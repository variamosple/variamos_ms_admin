import { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import type { AccessCheck } from "./AccessCheck.js";
import type { IAccessHierarchyRepository } from "./IAccessHierarchyRepository.js";
import { isProtectedRole, isSecuritySetting } from "./ProtectedRoles.js";

/**
 * Holders of this permission are at the top of the hierarchy: whoever can
 * create permissions can already grant anything.
 */
export const TOP_PERMISSION = "permissions::create";

/**
 * What lets an account manage the roles: removed from one's own role, or
 * lost with it, the account can no longer undo it (FEB-19).
 */
const OWN_ACCESS: readonly string[] = ["roles::update", "roles::delete"];

const MESSAGES = {
  noOperator: "Your session does not allow this action.",
  self: "You cannot perform this action on your own account.",
  account: "You cannot manage an account with permissions you do not hold.",
  role: "You cannot manage a role with permissions you do not hold.",
  lastTop: "This would leave no active account able to manage permissions.",
  permission:
    "Only accounts that can create permissions can rename or delete one.",
  topPermission: `The permission ${TOP_PERMISSION} cannot be renamed or deleted.`,
  noAccount: "This account does not exist.",
  noRole: "This role does not exist.",
  noPermission: "This permission does not exist.",
  noScheduledChange: "This planned change does not exist.",
  protectedRole:
    "This role is given to guests or to new accounts: it cannot be renamed or deleted.",
  protectedRolePermission:
    "Only accounts that can create permissions can add a permission to a role given to guests or to new accounts.",
  setting:
    "Only accounts that can create permissions can change a security setting.",
  ownAccess:
    "You would lose a permission you need to manage roles: another account must do it.",
} as const;

type Removal = { userId?: string; roleId?: number };
type CheckOf<Kind extends AccessCheck["kind"]> = Extract<
  AccessCheck,
  { kind: Kind }
>;

/** The operator of a check, and whether they hold a set of permissions. */
interface Operator {
  id: string;
  isTop: boolean;
  includes: (permissions: readonly string[]) => boolean;
}

// Each refusal names its code and reason; null lets the operation go on
interface Reason {
  code: DomainErrorCodes;
  message: string;
}
type Refusal = Reason | null;

const forbidden = (message: string): Reason => ({
  code: DomainErrorCodes.FORBIDDEN,
  message,
});

// An unknown target is refused: the operation would act on nothing, or on
// another row than the one checked (EV-144 lot 1, AUTH-10)
const notFound = (message: string): Reason => ({
  code: DomainErrorCodes.ENTITY_NOT_FOUND,
  message,
});

/**
 * Role hierarchy (EV-70 lot 2, T-10). An operator manages a role or an
 * account only if all its permissions are included in the operator's; the
 * top (TOP_PERMISSION) manages everything. Nobody acts on their own account,
 * and the last active top account cannot lose its access. Only the top
 * renames or deletes a permission, and never the top permission itself
 * (EV-144 lot 1, AUTH-03). The roles given to guests and new accounts are
 * never renamed or deleted, and only the top adds a permission to them; only
 * the top changes a security setting (EV-144 lot 2). Permissions are read
 * from the database, not from the session token, which may be old.
 */
export class AccessHierarchyUseCase {
  public constructor(private readonly repository: IAccessHierarchyRepository) {}

  /**
   * Serializes an access check and its mutation in one locked transaction so
   * concurrent requests cannot bypass hierarchy invariants.
   */
  public runSerialized<T>(work: () => Promise<T>): Promise<T> {
    return this.repository.inLock ? this.repository.inLock(work) : work();
  }

  public async authorize(
    operatorId: string | undefined,
    check: AccessCheck,
  ): Promise<ResponseModel<void>> {
    const response = new ResponseModel<void>("authorizeAccess");
    const refuse = (reason: Reason) =>
      response.withError(reason.code, reason.message);

    if (!operatorId) return refuse(forbidden(MESSAGES.noOperator));
    const account = await this.repository.getAccountPermissions(operatorId);
    if (!account?.isActive) return refuse(forbidden(MESSAGES.noOperator));

    const held = new Set(account.permissions);
    const isTop = held.has(TOP_PERMISSION);
    const operator: Operator = {
      id: operatorId,
      isTop,
      includes: (permissions) =>
        isTop || permissions.every((permission) => held.has(permission)),
    };

    const refusal = await this.refusalOf(operator, check);
    return refusal ? refuse(refusal) : response;
  }

  private refusalOf(operator: Operator, check: AccessCheck): Promise<Refusal> {
    switch (check.kind) {
      case "assign-role":
      case "remove-role":
        return this.roleAssignmentRefusal(operator, check);
      case "add-permission":
      case "remove-permission":
        return this.rolePermissionRefusal(operator, check);
      case "update-role":
      case "delete-role":
        return this.roleRefusal(operator, check);
      case "update-permission":
      case "delete-permission":
        return this.permissionRefusal(operator, check);
      case "change-setting":
      case "change-scheduled-setting":
        return this.settingRefusal(operator, check);
      default:
        return this.accountRefusal(operator, check);
    }
  }

  private async roleAssignmentRefusal(
    operator: Operator,
    check: CheckOf<"assign-role" | "remove-role">,
  ): Promise<Refusal> {
    if (check.userId === operator.id) return forbidden(MESSAGES.self);
    const target = await this.repository.getAccountPermissions(check.userId);
    if (!target) return notFound(MESSAGES.noAccount);
    if (!operator.includes(target.permissions)) {
      return forbidden(MESSAGES.account);
    }
    const rolePermissions = await this.repository.getRolePermissions(
      check.roleId,
    );
    if (!rolePermissions) return notFound(MESSAGES.noRole);
    if (!operator.includes(rolePermissions)) return forbidden(MESSAGES.role);
    if (
      check.kind === "remove-role" &&
      rolePermissions.includes(TOP_PERMISSION) &&
      (await this.leavesNoTop({ userId: check.userId, roleId: check.roleId }))
    ) {
      return forbidden(MESSAGES.lastTop);
    }
    return null;
  }

  private async rolePermissionRefusal(
    operator: Operator,
    check: CheckOf<"add-permission" | "remove-permission">,
  ): Promise<Refusal> {
    const rolePermissions = await this.repository.getRolePermissions(
      check.roleId,
    );
    if (!rolePermissions) return notFound(MESSAGES.noRole);
    const name = await this.repository.getPermissionName(check.permissionId);
    if (name === null) return notFound(MESSAGES.noPermission);
    if (!operator.includes([...rolePermissions, name])) {
      return forbidden(MESSAGES.role);
    }
    // What a guest or a new account holds, anyone holds (AUTH-05, AUTH-21)
    if (
      check.kind === "add-permission" &&
      !operator.isTop &&
      (await this.isProtected(check.roleId))
    ) {
      return forbidden(MESSAGES.protectedRolePermission);
    }
    if (
      check.kind === "remove-permission" &&
      (await this.losesOwnAccess(operator, [name], check.roleId))
    ) {
      return forbidden(MESSAGES.ownAccess);
    }
    if (
      check.kind === "remove-permission" &&
      name === TOP_PERMISSION &&
      (await this.leavesNoTop({ roleId: check.roleId }))
    ) {
      return forbidden(MESSAGES.lastTop);
    }
    return null;
  }

  private async roleRefusal(
    operator: Operator,
    check: CheckOf<"update-role" | "delete-role">,
  ): Promise<Refusal> {
    const rolePermissions = await this.repository.getRolePermissions(
      check.roleId,
    );
    if (!rolePermissions) return notFound(MESSAGES.noRole);
    // Without them, guests lose their access and every sign-up fails on the
    // trigger that gives them: the top is refused too (AUTH-21)
    if (await this.isProtected(check.roleId)) {
      return forbidden(MESSAGES.protectedRole);
    }
    if (!operator.includes(rolePermissions)) return forbidden(MESSAGES.role);
    if (
      check.kind === "delete-role" &&
      (await this.losesOwnAccess(operator, rolePermissions, check.roleId))
    ) {
      return forbidden(MESSAGES.ownAccess);
    }
    if (
      check.kind === "delete-role" &&
      rolePermissions.includes(TOP_PERMISSION) &&
      (await this.leavesNoTop({ roleId: check.roleId }))
    ) {
      return forbidden(MESSAGES.lastTop);
    }
    return null;
  }

  // A permission is the hierarchy itself: renaming one into another, or
  // deleting it, changes what every role holding it can do
  private async permissionRefusal(
    operator: Operator,
    check: CheckOf<"update-permission" | "delete-permission">,
  ): Promise<Refusal> {
    if (!operator.isTop) return forbidden(MESSAGES.permission);
    const name = await this.repository.getPermissionName(check.permissionId);
    if (name === null) return notFound(MESSAGES.noPermission);
    if (name === TOP_PERMISSION) return forbidden(MESSAGES.topPermission);
    return null;
  }

  // A planned change is checked by the key it will change (AUTH-22)
  private async settingRefusal(
    operator: Operator,
    check: CheckOf<"change-setting" | "change-scheduled-setting">,
  ): Promise<Refusal> {
    const key =
      check.kind === "change-setting"
        ? check.key
        : await this.repository.getScheduledChangeKey(check.changeId);
    if (key === null) return notFound(MESSAGES.noScheduledChange);
    if (isSecuritySetting(key) && !operator.isTop) {
      return forbidden(MESSAGES.setting);
    }
    return null;
  }

  private async isProtected(roleId: number): Promise<boolean> {
    return isProtectedRole(await this.repository.getProtectedRoles(), roleId);
  }

  private async accountRefusal(
    operator: Operator,
    check: CheckOf<
      | "disable-account"
      | "enable-account"
      | "delete-account"
      | "recovery-link"
      | "reset-mfa"
    >,
  ): Promise<Refusal> {
    const closes =
      check.kind === "disable-account" || check.kind === "delete-account";
    // Turning off one's own second factor asks for a code (/auth/mfa); a
    // recovery link for oneself would change the password without the
    // current one (AUTH-16)
    const sensitive =
      closes || check.kind === "reset-mfa" || check.kind === "recovery-link";
    if (check.userId === operator.id && sensitive) {
      return forbidden(MESSAGES.self);
    }
    const target = await this.repository.getAccountPermissions(check.userId);
    if (!target) return notFound(MESSAGES.noAccount);
    if (!operator.includes(target.permissions)) {
      return forbidden(MESSAGES.account);
    }
    if (
      closes &&
      target.permissions.includes(TOP_PERMISSION) &&
      (await this.leavesNoTop({ userId: check.userId }))
    ) {
      return forbidden(MESSAGES.lastTop);
    }
    return null;
  }

  // True when the operator holds one of these role management permissions
  // through this role only
  private async losesOwnAccess(
    operator: Operator,
    permissions: readonly string[],
    roleId: number,
  ): Promise<boolean> {
    for (const permission of OWN_ACCESS) {
      if (!permissions.includes(permission)) continue;
      const own = (await this.repository.listActiveHolders(permission)).filter(
        (holder) => holder.userId === operator.id,
      );
      if (
        own.some((holder) => holder.roleId === roleId) &&
        own.every((holder) => holder.roleId === roleId)
      ) {
        return true;
      }
    }
    return false;
  }

  // True when no other active account would hold the top permission
  private async leavesNoTop(removal: Removal): Promise<boolean> {
    const remaining = (
      await this.repository.listActiveHolders(TOP_PERMISSION)
    ).filter(
      (holder) =>
        !(
          (removal.userId === undefined || holder.userId === removal.userId) &&
          (removal.roleId === undefined || holder.roleId === removal.roleId)
        ),
    );
    return remaining.length === 0;
  }
}
