import { MicroServiceAuditEntry } from "./MicroServiceAuditEntry.js";

const entry = (details: Record<string, unknown>) =>
  new MicroServiceAuditEntry({
    id: 7,
    serviceName: "variamos_ms_notifications",
    actionType: "CONFIG_UPDATE",
    details,
    performedBy: "admin@example.com",
    createdAt: new Date("2026-10-16T00:00:00Z"),
  });

describe("MicroServiceAuditEntry.withSecretsMasked", () => {
  const secretKeys = new Set(["notification.smtp.password"]);

  it("masks the value of a secret configuration update", () => {
    const masked = entry({
      key: "notification.smtp.password",
      newValue: "smtp-password-value",
    }).withSecretsMasked(secretKeys);

    expect(masked.details).toEqual({
      key: "notification.smtp.password",
      newValue: "********",
    });
    expect(masked.performedBy).toBe("admin@example.com");
  });

  it("keeps the value of a non-secret update", () => {
    const original = entry({ key: "monitoring.interval", newValue: "30" });

    expect(original.withSecretsMasked(secretKeys)).toBe(original);
  });

  it("keeps entries without a configuration value", () => {
    const original = entry({ target: "variamos_ms_notifications" });

    expect(original.withSecretsMasked(secretKeys)).toBe(original);
  });
});

describe("MicroServiceAuditEntry, required fields (TST-BACK-07)", () => {
  const fields = {
    serviceName: "variamos_ms_notifications",
    actionType: "CONFIG_UPDATE",
    details: {},
    performedBy: "admin@example.com",
    createdAt: new Date("2026-10-16T00:00:00Z"),
  };

  it.each(["", "   "])("refuses the service name %j", (serviceName) => {
    expect(
      () => new MicroServiceAuditEntry({ ...fields, serviceName }),
    ).toThrow("Service name is required");
  });

  it.each(["", "  "])("refuses the action type %j", (actionType) => {
    expect(() => new MicroServiceAuditEntry({ ...fields, actionType })).toThrow(
      "Action type is required",
    );
  });

  it("keeps the fields of an entry and the name of the account", () => {
    const entry = new MicroServiceAuditEntry({
      ...fields,
      id: 3,
      performedByName: "Ada",
    });

    expect(entry).toMatchObject({
      id: 3,
      serviceName: "variamos_ms_notifications",
      actionType: "CONFIG_UPDATE",
      performedBy: "admin@example.com",
      performedByName: "Ada",
    });
  });
});
