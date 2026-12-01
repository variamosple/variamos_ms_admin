/**
 * An operation on a role, a permission, an account or a setting, checked
 * against the role hierarchy.
 */
export type AccessCheck =
  | { kind: "assign-role" | "remove-role"; userId: string; roleId: number }
  | {
      kind: "add-permission" | "remove-permission";
      roleId: number;
      permissionId: number;
    }
  | { kind: "update-role" | "delete-role"; roleId: number }
  | { kind: "update-permission" | "delete-permission"; permissionId: number }
  /** A setting changed now, or planned (EV-144 lot 2, AUTH-22). */
  | { kind: "change-setting"; key: string }
  | { kind: "change-scheduled-setting"; changeId: number }
  | {
      kind:
        | "disable-account"
        | "enable-account"
        | "delete-account"
        | "recovery-link"
        | "reset-mfa";
      userId: string;
    };
