import {
  isProtectedRole,
  isSecuritySetting,
  protectedRolesOf,
} from "./ProtectedRoles.js";

describe("ProtectedRoles (EV-144 lot 2)", () => {
  it("reads the guest role and the sign-up roles", () => {
    expect(protectedRolesOf({ guest: 4, signUp: [2, 3] })).toEqual({
      guestRoleId: 4,
      signUpRoleIds: [2, 3],
    });
  });

  it.each([0, -1, 1.5, "4", null, undefined, Number.NaN, 2 ** 53])(
    "reads no guest role from %j",
    (guest) => {
      expect(protectedRolesOf({ guest, signUp: [] }).guestRoleId).toBeNull();
    },
  );

  it("leaves out what is not a role id among the sign-up roles", () => {
    expect(
      protectedRolesOf({ guest: 0, signUp: [2, "3", 0, -1, 1.5, null, 5] })
        .signUpRoleIds,
    ).toEqual([2, 5]);
  });

  it.each([undefined, null, 3, "2,3", { 0: 2 }])(
    "reads no sign-up role from %j",
    (signUp) => {
      expect(protectedRolesOf({ guest: 4, signUp }).signUpRoleIds).toEqual([]);
    },
  );

  it("names the guest role and the sign-up roles as protected, no other", () => {
    const roles = { guestRoleId: 4, signUpRoleIds: [2, 3] };

    expect([1, 2, 3, 4, 5].map((id) => isProtectedRole(roles, id))).toEqual([
      false,
      true,
      true,
      true,
      false,
    ]);
    expect(isProtectedRole({ guestRoleId: null, signUpRoleIds: [] }, 0)).toBe(
      false,
    );
  });

  it.each([
    ["security.lockout.max_attempts", true],
    ["security.roles.guest_role_id", true],
    ["site.name", false],
    ["monitoring.alerts.recipients", false],
    ["security-alerts.key", false],
    ["my.security.key", false],
  ])("judges %s as a security setting: %s", (key, expected) => {
    expect(isSecuritySetting(key)).toBe(expected);
  });
});
