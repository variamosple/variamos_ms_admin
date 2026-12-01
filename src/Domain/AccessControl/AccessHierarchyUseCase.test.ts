import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import type { AccessCheck } from "./AccessCheck.js";
import { AccessHierarchyUseCase } from "./AccessHierarchyUseCase.js";
import type { IAccessHierarchyRepository } from "./IAccessHierarchyRepository.js";

/** Roles shaped like production: the top role does not include the others. */
const ROLES: Record<number, string[]> = {
  1: [
    "permissions::create",
    "roles::assign",
    "roles::update",
    "users::update",
    "users::delete",
  ],
  2: ["languages::publish::all", "product-line::create"],
  3: ["languages::get::public", "languages::query"],
  4: [
    "roles::assign",
    "users::update",
    "languages::get::public",
    "languages::query",
  ],
  5: ["permissions::create"],
  // Given to guests (6) and to new accounts (7), as named by the configuration
  6: ["languages::get::public"],
  7: ["languages::query"],
  // Role managers below the top (FEB-19)
  8: ["roles::update", "roles::delete", "languages::query"],
  9: ["roles::update", "roles::delete"],
};
const PROTECTED = { guestRoleId: 6, signUpRoleIds: [7] };
const NO_PROTECTED_ROLES = { guestRoleId: null, signUpRoleIds: [] };
// Planned setting changes, by id
const PLANNED_KEYS: Record<number, string> = {
  1: "security.lockout.max_attempts",
  2: "site.name",
};
const PERMISSION_NAMES: Record<number, string> = {
  10: "languages::query",
  11: "users::delete",
  12: "permissions::create",
  13: "roles::update",
};

function setup(
  accounts: Record<string, { roles: number[]; active?: boolean }>,
) {
  const repository: IAccessHierarchyRepository = {
    getAccountPermissions: async (userId) => {
      const account = accounts[userId];
      if (!account) return null;
      return {
        isActive: account.active ?? true,
        permissions: [...new Set(account.roles.flatMap((r) => ROLES[r] ?? []))],
      };
    },
    getRolePermissions: async (roleId) => ROLES[roleId] ?? null,
    getPermissionName: async (id) => PERMISSION_NAMES[id] ?? null,
    getProtectedRoles: async () => PROTECTED,
    getScheduledChangeKey: async (id) => PLANNED_KEYS[id] ?? null,
    listActiveHolders: async (permission) =>
      Object.entries(accounts).flatMap(([userId, account]) =>
        account.active === false
          ? []
          : account.roles
              .filter((r) => ROLES[r]?.includes(permission))
              .map((roleId) => ({ userId, roleId })),
      ),
  };
  const useCase = new AccessHierarchyUseCase(repository);
  const authorize = async (
    operatorId: string | undefined,
    check: AccessCheck,
  ) => (await useCase.authorize(operatorId, check)).errorCode;
  // The reason of a refusal, where two refusals share a code
  const reason = async (operatorId: string, check: AccessCheck) =>
    (await useCase.authorize(operatorId, check)).message;
  return Object.assign(authorize, { reason });
}

const FORBIDDEN = DomainErrorCodes.FORBIDDEN;
const NOT_FOUND = DomainErrorCodes.ENTITY_NOT_FOUND;

describe("AccessHierarchyUseCase", () => {
  const accounts = {
    admin: { roles: [1] },
    admin2: { roles: [1] },
    manager: { roles: [4] },
    director: { roles: [2] },
    developer: { roles: [3] },
    disabledAdmin: { roles: [1], active: false },
  };
  const authorize = setup(accounts);

  describe("top accounts (permissions::create)", () => {
    it.each([2, 3, 4])(
      "assign role %i, even one they do not include",
      async (roleId) => {
        await expect(
          authorize("admin", {
            kind: "assign-role",
            userId: "developer",
            roleId,
          }),
        ).resolves.toBeUndefined();
      },
    );

    it("act on another top account (same rank)", async () => {
      await expect(
        authorize("admin", { kind: "disable-account", userId: "admin2" }),
      ).resolves.toBeUndefined();
      await expect(
        authorize("admin", { kind: "recovery-link", userId: "admin2" }),
      ).resolves.toBeUndefined();
      await expect(
        authorize("admin", { kind: "reset-mfa", userId: "admin2" }),
      ).resolves.toBeUndefined();
    });

    it("add any permission to a role, a new one included", async () => {
      await expect(
        authorize("admin", {
          kind: "add-permission",
          roleId: 1,
          permissionId: 10,
        }),
      ).resolves.toBeUndefined();
    });
  });

  describe("accounts below the top", () => {
    it("assign a role included in theirs", async () => {
      await expect(
        authorize("manager", {
          kind: "assign-role",
          userId: "developer",
          roleId: 3,
        }),
      ).resolves.toBeUndefined();
    });

    it.each([
      ["a role with permissions they lack", 2],
      ["the top role", 1],
    ])("cannot assign %s", async (_label, roleId) => {
      await expect(
        authorize("manager", {
          kind: "assign-role",
          userId: "developer",
          roleId,
        }),
      ).resolves.toBe(FORBIDDEN);
    });

    it("cannot act on an account above them", async () => {
      await expect(
        authorize("manager", { kind: "recovery-link", userId: "admin" }),
      ).resolves.toBe(FORBIDDEN);
      await expect(
        authorize("manager", { kind: "reset-mfa", userId: "admin" }),
      ).resolves.toBe(FORBIDDEN);
      await expect(
        authorize("manager", { kind: "disable-account", userId: "director" }),
      ).resolves.toBe(FORBIDDEN);
    });

    it("cannot assign or remove a role on an account above them", async () => {
      for (const kind of ["assign-role", "remove-role"] as const) {
        await expect(
          authorize("manager", { kind, userId: "admin", roleId: 3 }),
        ).resolves.toBe(FORBIDDEN);
      }
    });

    it("cannot add to a role a permission they do not hold", async () => {
      await expect(
        authorize("manager", {
          kind: "add-permission",
          roleId: 4,
          permissionId: 11,
        }),
      ).resolves.toBe(FORBIDDEN);
      await expect(
        authorize("manager", {
          kind: "add-permission",
          roleId: 3,
          permissionId: 10,
        }),
      ).resolves.toBeUndefined();
    });

    it("cannot change or delete a role above them", async () => {
      await expect(
        authorize("manager", { kind: "update-role", roleId: 1 }),
      ).resolves.toBe(FORBIDDEN);
      await expect(
        authorize("manager", { kind: "delete-role", roleId: 2 }),
      ).resolves.toBe(FORBIDDEN);
    });
  });

  describe("own account", () => {
    it.each<AccessCheck["kind"]>(["assign-role", "remove-role"])(
      "%s on oneself is refused, top included",
      async (kind) => {
        await expect(
          authorize("admin", {
            kind,
            userId: "admin",
            roleId: 3,
          } as AccessCheck),
        ).resolves.toBe(FORBIDDEN);
      },
    );

    it.each<AccessCheck["kind"]>([
      "disable-account",
      "delete-account",
      "reset-mfa",
      // EV-144 lot 3 (AUTH-16)
      "recovery-link",
    ])("%s on oneself is refused", async (kind) => {
      await expect(
        authorize("admin", { kind, userId: "admin" } as AccessCheck),
      ).resolves.toBe(FORBIDDEN);
    });
  });

  // EV-144 lot 3 (FEB-19): an account removed from itself what let it
  // manage the roles, and could not undo it
  describe("one's own role management permissions", () => {
    const OWN_ACCESS_REFUSED =
      "You would lose a permission you need to manage roles: another account must do it.";

    it.each<[string, AccessCheck]>([
      [
        "removing roles::update from the only role that gives it",
        { kind: "remove-permission", roleId: 8, permissionId: 13 },
      ],
      [
        "deleting the only role that gives it",
        { kind: "delete-role", roleId: 8 },
      ],
    ])("refuses %s", async (_label, check) => {
      const manager = setup({ manager: { roles: [8] } });

      await expect(manager("manager", check)).resolves.toBe(FORBIDDEN);
      await expect(manager.reason("manager", check)).resolves.toBe(
        OWN_ACCESS_REFUSED,
      );
    });

    it.each<[string, AccessCheck]>([
      [
        "removing roles::update from a role",
        { kind: "remove-permission", roleId: 8, permissionId: 13 },
      ],
      ["deleting a role", { kind: "delete-role", roleId: 8 }],
    ])("allows %s when another role still gives it", async (_label, check) => {
      const manager = setup({ manager: { roles: [8, 9] } });

      await expect(manager("manager", check)).resolves.toBeUndefined();
    });

    it("allows removing it from a role the operator does not hold", async () => {
      const managers = setup({
        manager: { roles: [9, 3] },
        other: { roles: [8] },
      });

      await expect(
        managers("manager", {
          kind: "remove-permission",
          roleId: 8,
          permissionId: 13,
        }),
      ).resolves.toBeUndefined();
    });
  });

  describe("last active top account", () => {
    it.each<[string, AccessCheck]>([
      [
        "removing the top permission from the top role",
        { kind: "remove-permission", roleId: 1, permissionId: 12 },
      ],
      ["deleting the top role", { kind: "delete-role", roleId: 1 }],
    ])("is protected against %s", async (_label, check) => {
      await expect(authorize("admin", check)).resolves.toBe(FORBIDDEN);
    });

    it.each<[string, AccessCheck]>([
      [
        "removing the top permission",
        { kind: "remove-permission", roleId: 1, permissionId: 12 },
      ],
      ["deleting the top role", { kind: "delete-role", roleId: 1 }],
    ])(
      "allows %s while another role keeps an active top account",
      async (_label, check) => {
        // admin keeps the role management permissions through role 9
        const twoTopRoles = setup({
          admin: { roles: [1, 9] },
          keeper: { roles: [5] },
        });

        await expect(twoTopRoles("admin", check)).resolves.toBeUndefined();
      },
    );

    it.each<[string, AccessCheck]>([
      ["updating the top role", { kind: "update-role", roleId: 1 }],
      [
        "removing another permission from it",
        { kind: "remove-permission", roleId: 1, permissionId: 11 },
      ],
      [
        "adding the top permission to it",
        { kind: "add-permission", roleId: 1, permissionId: 12 },
      ],
    ])("does not block %s", async (_label, check) => {
      await expect(authorize("admin", check)).resolves.toBeUndefined();
    });

    it("does not count a disabled account as remaining", async () => {
      const keeperDisabled = setup({
        admin: { roles: [1] },
        keeper: { roles: [5], active: false },
      });

      await expect(
        keeperDisabled("admin", { kind: "delete-role", roleId: 1 }),
      ).resolves.toBe(FORBIDDEN);
    });
  });

  describe("operator", () => {
    it.each([
      ["no session user", undefined],
      ["an unknown account", "ghost"],
      ["a disabled account", "disabledAdmin"],
    ])("is refused for %s", async (_label, operatorId) => {
      await expect(
        authorize(operatorId, {
          kind: "assign-role",
          userId: "developer",
          roleId: 3,
        }),
      ).resolves.toBe(FORBIDDEN);
    });
  });

  // EV-144 lot 1 (AUTH-03): renaming a permission into the top one, or
  // deleting the top one, changes the hierarchy itself
  describe("renaming or deleting a permission", () => {
    it.each(["update-permission", "delete-permission"] as const)(
      "%s is allowed to a top account",
      async (kind) => {
        await expect(
          authorize("admin", { kind, permissionId: 10 }),
        ).resolves.toBeUndefined();
      },
    );

    it.each([
      ["update-permission", "manager"],
      ["delete-permission", "manager"],
      ["update-permission", "director"],
      ["delete-permission", "developer"],
    ] as const)(
      "%s is refused to %s, below the top, even on a permission they hold",
      async (kind, operatorId) => {
        await expect(
          authorize(operatorId, { kind, permissionId: 10 }),
        ).resolves.toBe(FORBIDDEN);
      },
    );

    it.each(["update-permission", "delete-permission"] as const)(
      "%s of the top permission is refused, even to the top",
      async (kind) => {
        await expect(
          authorize("admin", { kind, permissionId: 12 }),
        ).resolves.toBe(FORBIDDEN);
      },
    );

    it("says why a top account cannot touch the top permission", async () => {
      const useCase = new AccessHierarchyUseCase({
        getAccountPermissions: async () => ({
          isActive: true,
          permissions: ["permissions::create"],
        }),
        getRolePermissions: async () => null,
        getPermissionName: async () => "permissions::create",
        listActiveHolders: async () => [],
        getProtectedRoles: async () => NO_PROTECTED_ROLES,
        getScheduledChangeKey: async () => null,
      });

      const response = await useCase.authorize("admin", {
        kind: "delete-permission",
        permissionId: 12,
      });

      expect(response.message).toBe(
        "The permission permissions::create cannot be renamed or deleted.",
      );
    });

    it("refuses an account below the top before telling whether the permission exists", async () => {
      await expect(
        authorize("manager", { kind: "update-permission", permissionId: 99 }),
      ).resolves.toBe(FORBIDDEN);
    });
  });

  // EV-144 lot 1 (AUTH-10): an unknown target is not found, never allowed
  describe("unknown targets", () => {
    it.each([
      ["an account", { kind: "disable-account", userId: "ghost" }],
      ["an account", { kind: "enable-account", userId: "ghost" }],
      ["an account", { kind: "delete-account", userId: "ghost" }],
      ["an account", { kind: "recovery-link", userId: "ghost" }],
      ["an account", { kind: "reset-mfa", userId: "ghost" }],
      ["an account", { kind: "assign-role", userId: "ghost", roleId: 3 }],
      ["an account", { kind: "remove-role", userId: "ghost", roleId: 3 }],
      ["a role", { kind: "assign-role", userId: "developer", roleId: 99 }],
      ["a role", { kind: "remove-role", userId: "developer", roleId: 99 }],
      ["a role", { kind: "update-role", roleId: 99 }],
      ["a role", { kind: "delete-role", roleId: 99 }],
      ["a role", { kind: "add-permission", roleId: 99, permissionId: 10 }],
      ["a role", { kind: "remove-permission", roleId: 99, permissionId: 10 }],
      ["a permission", { kind: "add-permission", roleId: 3, permissionId: 99 }],
      [
        "a permission",
        { kind: "remove-permission", roleId: 3, permissionId: 99 },
      ],
      ["a permission", { kind: "update-permission", permissionId: 99 }],
      ["a permission", { kind: "delete-permission", permissionId: 99 }],
    ] as [string, AccessCheck][])(
      "refuses %s that does not exist: %j",
      async (_label, check) => {
        await expect(authorize("admin", check)).resolves.toBe(NOT_FOUND);
      },
    );

    it.each([
      [
        "account",
        { kind: "disable-account", userId: "ghost" },
        "This account does not exist.",
      ],
      [
        "role",
        { kind: "delete-role", roleId: 99 },
        "This role does not exist.",
      ],
      [
        "permission",
        { kind: "add-permission", roleId: 3, permissionId: 99 },
        "This permission does not exist.",
      ],
    ] as [string, AccessCheck, string][])(
      "names the missing %s",
      async (_label, check, message) => {
        const useCase = new AccessHierarchyUseCase({
          getAccountPermissions: async (userId) =>
            userId === "admin"
              ? { isActive: true, permissions: ["permissions::create"] }
              : null,
          getRolePermissions: async (roleId) => (roleId === 3 ? [] : null),
          getPermissionName: async () => null,
          listActiveHolders: async () => [],
          getProtectedRoles: async () => NO_PROTECTED_ROLES,
          getScheduledChangeKey: async () => null,
        });

        const response = await useCase.authorize("admin", check);

        expect(response).toMatchObject({ errorCode: NOT_FOUND, message });
      },
    );
  });

  // EV-144 lot 2 (AUTH-05, AUTH-21): a guest or a new account holds what
  // these roles hold, and the sign-up fails without the roles it gives
  describe("roles given to guests and new accounts", () => {
    it.each([
      ["update-role", 6],
      ["delete-role", 6],
      ["update-role", 7],
      ["delete-role", 7],
    ] as const)(
      "%s of role %i is refused, even to the top",
      async (kind, roleId) => {
        await expect(authorize("admin", { kind, roleId })).resolves.toBe(
          FORBIDDEN,
        );
      },
    );

    it("says why the role cannot be renamed or deleted", async () => {
      const response = await new AccessHierarchyUseCase({
        getAccountPermissions: async () => ({
          isActive: true,
          permissions: ["permissions::create"],
        }),
        getRolePermissions: async () => [],
        getPermissionName: async () => null,
        listActiveHolders: async () => [],
        getProtectedRoles: async () => PROTECTED,
        getScheduledChangeKey: async () => null,
      }).authorize("admin", { kind: "delete-role", roleId: 7 });

      expect(response.message).toBe(
        "This role is given to guests or to new accounts: it cannot be renamed or deleted.",
      );
    });

    it("lets an account below the top manage another role it includes", async () => {
      await expect(
        authorize("manager", { kind: "update-role", roleId: 3 }),
      ).resolves.toBeUndefined();
    });

    // The manager holds the role's permissions and the one added: the
    // hierarchy alone let it through
    it.each([6, 7])(
      "refuses an account below the top adding a permission to role %i",
      async (roleId) => {
        await expect(
          authorize("manager", {
            kind: "add-permission",
            roleId,
            permissionId: 10,
          }),
        ).resolves.toBe(FORBIDDEN);
      },
    );

    it("lets the top add a permission to the guest role", async () => {
      await expect(
        authorize("admin", {
          kind: "add-permission",
          roleId: 6,
          permissionId: 11,
        }),
      ).resolves.toBeUndefined();
    });

    it("lets an account below the top remove a permission it holds", async () => {
      await expect(
        authorize("manager", {
          kind: "remove-permission",
          roleId: 7,
          permissionId: 10,
        }),
      ).resolves.toBeUndefined();
    });

    it("lets an account below the top add a permission to another role", async () => {
      await expect(
        authorize("manager", {
          kind: "add-permission",
          roleId: 3,
          permissionId: 10,
        }),
      ).resolves.toBeUndefined();
    });
  });

  // EV-144 lot 2 (AUTH-22): lockout, passwords and alerts are changed by the
  // top only, now or planned
  describe("security settings", () => {
    it("refuses a security setting to an account below the top", async () => {
      const response = await new AccessHierarchyUseCase({
        getAccountPermissions: async () => ({
          isActive: true,
          permissions: ["configurations::update"],
        }),
        getRolePermissions: async () => null,
        getPermissionName: async () => null,
        listActiveHolders: async () => [],
        getProtectedRoles: async () => NO_PROTECTED_ROLES,
        getScheduledChangeKey: async () => null,
      }).authorize("manager", {
        kind: "change-setting",
        key: "security.alerts.new_device.scope",
      });

      expect(response).toMatchObject({
        errorCode: FORBIDDEN,
        message:
          "Only accounts that can create permissions can change a security setting.",
      });
    });

    it.each([
      [
        "manager",
        { kind: "change-setting", key: "security.lockout.max_attempts" },
        FORBIDDEN,
      ],
      [
        "admin",
        { kind: "change-setting", key: "security.lockout.max_attempts" },
        undefined,
      ],
      ["manager", { kind: "change-setting", key: "site.name" }, undefined],
      ["manager", { kind: "change-scheduled-setting", changeId: 1 }, FORBIDDEN],
      ["admin", { kind: "change-scheduled-setting", changeId: 1 }, undefined],
      ["manager", { kind: "change-scheduled-setting", changeId: 2 }, undefined],
      ["admin", { kind: "change-scheduled-setting", changeId: 99 }, NOT_FOUND],
    ] as [string, AccessCheck, DomainErrorCodes | undefined][])(
      "%s, %j: %s",
      async (operator, check, expected) => {
        await expect(authorize(operator, check)).resolves.toBe(expected);
      },
    );

    it("names the missing planned change", async () => {
      const response = await new AccessHierarchyUseCase({
        getAccountPermissions: async () => ({
          isActive: true,
          permissions: ["permissions::create"],
        }),
        getRolePermissions: async () => null,
        getPermissionName: async () => null,
        listActiveHolders: async () => [],
        getProtectedRoles: async () => NO_PROTECTED_ROLES,
        getScheduledChangeKey: async () => null,
      }).authorize("admin", { kind: "change-scheduled-setting", changeId: 4 });

      expect(response.message).toBe("This planned change does not exist.");
    });
  });
});
