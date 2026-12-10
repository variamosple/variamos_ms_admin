import { randomBytes } from "node:crypto";
import { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import { AesGcmSecretCipher } from "#src/Infrastructure/Security/AesGcmSecretCipher.js";
import VARIAMOS_ORM from "#src/Infrastructure/VariamosORM.js";
import { ConfigurationModel } from "../Configuration/Configuration.js";
import { SecretConfigurationValue } from "../Configuration/SecretConfigurationValue.js";
import { UserModel } from "../User/User.js";
import { MicroServiceAuditLogModel } from "./MicroServiceAuditLogModel.js";
import { MicroServiceConfigRepositoryImpl } from "./MicroServiceConfigRepository.js";
import { MicroServiceControlRepositoryImpl } from "./MicroServiceControlRepository.js";

const SECRET_VALUE = "smtp-password-value";

// Plain stand-ins for Sequelize rows: only the fields the repository reads
const configRow = (overrides: Record<string, unknown> = {}) => ({
  id: 3,
  key: "notification.smtp.password",
  value: SECRET_VALUE,
  type: "string",
  category: "notification",
  isSecret: true,
  isReadOnly: false,
  requiresMfa: false,
  targetServices: ["variamos_ms_notifications"],
  description: "SMTP password",
  updatedBy: "admin@example.com",
  update: vi.fn().mockResolvedValue(undefined),
  ...overrides,
});

const TRANSACTION = { LOCK: { UPDATE: "UPDATE" } };

const updateRequest = (value: string) =>
  new RequestModel("tx", {
    serviceName: "variamos_ms_notifications",
    key: "notification.smtp.password",
    value,
    operatorId: "operator@example.com",
  });

describe("microservice configurations and secrets", () => {
  const secrets = new SecretConfigurationValue(
    new AesGcmSecretCipher(randomBytes(32)),
  );
  let repository: MicroServiceConfigRepositoryImpl;

  beforeEach(() => {
    repository = new MicroServiceConfigRepositoryImpl({
      secrets,
    });
    vi.spyOn(MicroServiceAuditLogModel, "create").mockResolvedValue(
      {} as never,
    );
    // The callback runs at once, with a transaction that only names its lock
    vi.spyOn(VARIAMOS_ORM, "transaction").mockImplementation((async (
      write: (transaction: unknown) => Promise<unknown>,
    ) => write(TRANSACTION)) as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    [
      "a read-only configuration",
      { isReadOnly: true },
      "new",
      DomainErrorCodes.INVALID_INPUT,
    ],
    [
      "an MFA-protected configuration",
      { requiresMfa: true },
      "new",
      DomainErrorCodes.MFA_REQUIRED,
    ],
    [
      "the mask as a secret value",
      {},
      "********",
      DomainErrorCodes.INVALID_INPUT,
    ],
    [
      "a value of the wrong type",
      { isSecret: false, type: "number" },
      "twenty",
      DomainErrorCodes.INVALID_INPUT,
    ],
  ])(
    "refuses %s without writing anything",
    async (_label, overrides, value, code) => {
      const row = configRow(overrides);
      vi.spyOn(ConfigurationModel, "findOne").mockResolvedValue(row as never);

      const response = await repository.updateConfiguration(
        updateRequest(value),
      );

      expect(response.errorCode).toBe(code);
      expect(row.update).not.toHaveBeenCalled();
      expect(MicroServiceAuditLogModel.create).not.toHaveBeenCalled();
    },
  );

  it("updates a secret encrypted, without writing it to the audit log or the response", async () => {
    const row = configRow();
    row.update.mockImplementation(async (changes: { value: string }) => {
      row.value = changes.value;
    });
    vi.spyOn(ConfigurationModel, "findOne").mockResolvedValue(row as never);

    const response = await repository.updateConfiguration(
      updateRequest("new-smtp-password"),
    );

    expect(response.errorCode).toBeUndefined();
    const stored = row.update.mock.calls[0]?.[0]?.value;
    expect(SecretConfigurationValue.isEncrypted(stored)).toBe(true);
    expect(JSON.stringify(stored)).not.toContain("new-smtp-password");
    expect(secrets.decrypt("notification.smtp.password", stored)).toBe(
      "new-smtp-password",
    );
    expect(MicroServiceAuditLogModel.create).toHaveBeenCalledWith(
      expect.objectContaining({
        details: { key: "notification.smtp.password", newValue: "********" },
      }),
      { transaction: TRANSACTION },
    );
    expect(JSON.stringify(response)).not.toContain("new-smtp-password");
  });

  it("refuses to write a secret without an encryption key", async () => {
    repository = new MicroServiceConfigRepositoryImpl({
      secrets: new SecretConfigurationValue(new AesGcmSecretCipher(null)),
    });
    const row = configRow();
    vi.spyOn(ConfigurationModel, "findOne").mockResolvedValue(row as never);

    const response = await repository.updateConfiguration(
      updateRequest("new-smtp-password"),
    );

    expect(response.errorCode).toBe(DomainErrorCodes.UNAVAILABLE);
    expect(row.update).not.toHaveBeenCalled();
    expect(MicroServiceAuditLogModel.create).not.toHaveBeenCalled();
  });

  it("still writes a plain configuration without an encryption key", async () => {
    repository = new MicroServiceConfigRepositoryImpl({
      secrets: new SecretConfigurationValue(new AesGcmSecretCipher(null)),
    });
    const row = configRow({
      key: "notification.smtp.port",
      isSecret: false,
      type: "number",
    });
    vi.spyOn(ConfigurationModel, "findOne").mockResolvedValue(row as never);

    const response = await repository.updateConfiguration(
      new RequestModel("tx", {
        serviceName: "variamos_ms_notifications",
        key: "notification.smtp.port",
        value: "2525",
        operatorId: "operator@example.com",
      }),
    );

    expect(response.errorCode).toBeUndefined();
    expect(row.update).toHaveBeenCalledWith(
      expect.objectContaining({ value: 2525 }),
      { transaction: TRANSACTION },
    );
  });

  it("keeps a string key's value as typed, even when it looks like a number", async () => {
    const row = configRow({ key: "notification.smtp.host", isSecret: false });
    vi.spyOn(ConfigurationModel, "findOne").mockResolvedValue(row as never);

    const response = await repository.updateConfiguration(
      new RequestModel("tx", {
        serviceName: "variamos_ms_notifications",
        key: "notification.smtp.host",
        value: "2525",
        operatorId: "operator@example.com",
      }),
    );

    expect(response.errorCode).toBeUndefined();
    expect(row.update).toHaveBeenCalledWith(
      expect.objectContaining({ value: "2525" }),
      { transaction: TRANSACTION },
    );
  });

  it("writes the value and its audit line in one transaction, on the locked row", async () => {
    const row = configRow({ key: "notification.smtp.host", isSecret: false });
    const findOne = vi
      .spyOn(ConfigurationModel, "findOne")
      .mockResolvedValue(row as never);

    await repository.updateConfiguration(
      new RequestModel("tx", {
        serviceName: "variamos_ms_notifications",
        key: "notification.smtp.host",
        value: "smtp.example.com",
        operatorId: "operator@example.com",
      }),
    );

    expect(findOne).toHaveBeenCalledWith({
      where: { key: "notification.smtp.host" },
      lock: "UPDATE",
      transaction: TRANSACTION,
    });
    expect(row.update).toHaveBeenCalledWith(
      { value: "smtp.example.com", updatedBy: "operator@example.com" },
      { transaction: TRANSACTION },
    );
    expect(MicroServiceAuditLogModel.create).toHaveBeenCalledWith(
      expect.objectContaining({ serviceName: "variamos_ms_notifications" }),
      { transaction: TRANSACTION },
    );
  });

  it("keeps the targets of a key every service reads", async () => {
    const row = configRow({
      key: "notification.smtp.host",
      isSecret: false,
      targetServices: ["all"],
    });
    vi.spyOn(ConfigurationModel, "findOne").mockResolvedValue(row as never);

    const response = await repository.updateConfiguration(
      new RequestModel("tx", {
        serviceName: "vms_projects",
        key: "notification.smtp.host",
        value: "smtp.example.com",
        operatorId: "operator@example.com",
      }),
    );

    expect(response.errorCode).toBeUndefined();
    expect(row.update.mock.calls[0]?.[0]).not.toHaveProperty("targetServices");
  });

  it("refuses, without writing, a key of another service (MET-07)", async () => {
    const row = configRow({ key: "monitoring.alerts.recipients" });
    vi.spyOn(ConfigurationModel, "findOne").mockResolvedValue(row as never);

    const response = await repository.updateConfiguration(
      new RequestModel("tx", {
        serviceName: "vms_projects",
        key: "monitoring.alerts.recipients",
        value: "me@example.com",
        operatorId: "operator@example.com",
      }),
    );

    expect(response.errorCode).toBe(DomainErrorCodes.FORBIDDEN);
    expect(row.update).not.toHaveBeenCalled();
    expect(MicroServiceAuditLogModel.create).not.toHaveBeenCalled();
  });

  it("refuses, without creating it, a new key the list of settings could not read", async () => {
    vi.spyOn(ConfigurationModel, "findOne").mockResolvedValue(null);
    const create = vi.spyOn(ConfigurationModel, "create");

    const response = await repository.updateConfiguration(
      new RequestModel("tx", {
        serviceName: "vms_projects",
        key: "LOG_LEVEL",
        value: "debug",
        operatorId: "operator@example.com",
      }),
    );

    expect(response.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
    expect(create).not.toHaveBeenCalled();
    expect(MicroServiceAuditLogModel.create).not.toHaveBeenCalled();
  });

  it("creates a new key of the service in the transaction", async () => {
    vi.spyOn(ConfigurationModel, "findOne").mockResolvedValue(null);
    const create = vi
      .spyOn(ConfigurationModel, "create")
      .mockResolvedValue(
        configRow({ key: "app.log_level", isSecret: false }) as never,
      );

    const response = await repository.updateConfiguration(
      new RequestModel("tx", {
        serviceName: "vms_projects",
        key: "app.log_level",
        value: "debug",
        operatorId: "operator@example.com",
      }),
    );

    expect(response.errorCode).toBeUndefined();
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        key: "app.log_level",
        category: "env",
        targetServices: ["vms_projects"],
      }),
      { transaction: TRANSACTION },
    );
  });

  it("answers a system error when the transaction fails", async () => {
    vi.mocked(VARIAMOS_ORM.transaction).mockRejectedValue(new Error("down"));

    const response = await repository.updateConfiguration(
      updateRequest("new-smtp-password"),
    );

    expect(response.errorCode).toBe(DomainErrorCodes.SYSTEM_ERROR);
  });

  it("never returns a secret value when listing configurations", async () => {
    vi.spyOn(ConfigurationModel, "findAll").mockResolvedValue([
      configRow(),
      configRow({
        key: "notification.smtp.user",
        value: secrets.encrypt("notification.smtp.user", SECRET_VALUE),
      }),
      configRow({
        key: "notification.smtp.port",
        value: "587",
        isSecret: false,
      }),
    ] as never);

    const response = await repository.queryConfigurations(
      new RequestModel("tx", "variamos_ms_notifications"),
    );

    const json = JSON.stringify(response);
    expect(json).not.toContain(SECRET_VALUE);
    expect(json).toContain('"value":"587"');
  });

  it("masks secret values stored in clear by older audit entries", async () => {
    vi.spyOn(MicroServiceAuditLogModel, "findAll").mockResolvedValue([
      {
        id: 1,
        serviceName: "variamos_ms_notifications",
        actionType: "CONFIG_UPDATE",
        details: { key: "notification.smtp.password", newValue: SECRET_VALUE },
        performedBy: "admin@example.com",
        createdAt: new Date(),
      },
      {
        id: 2,
        serviceName: "variamos_ms_notifications",
        actionType: "CONFIG_UPDATE",
        details: { key: "notification.smtp.port", newValue: "587" },
        performedBy: "admin@example.com",
        createdAt: new Date(),
      },
    ] as never);
    vi.spyOn(ConfigurationModel, "findAll").mockResolvedValue([
      { key: "notification.smtp.password" },
    ] as never);

    const response = await new MicroServiceControlRepositoryImpl({
      docker: { socketPath: "/nonexistent/docker.sock" },
    }).queryAuditLogs(
      new RequestModel("tx", { serviceName: "variamos_ms_notifications" }),
    );

    const json = JSON.stringify(response);
    expect(json).not.toContain(SECRET_VALUE);
    expect(response.data?.[0]?.details.newValue).toBe("********");
    expect(response.data?.[1]?.details.newValue).toBe("587");
  });

  it("gives the name of the account that acted, by its identifier (EV-162)", async () => {
    const accountId = "6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b";
    vi.spyOn(MicroServiceAuditLogModel, "findAll").mockResolvedValue([
      {
        id: 1,
        serviceName: "variamos_ms_notifications",
        actionType: "START",
        details: {},
        performedBy: accountId,
        createdAt: new Date(),
      },
      {
        id: 2,
        serviceName: "variamos_ms_notifications",
        actionType: "STOP",
        details: {},
        performedBy: "admin@example.com",
        createdAt: new Date(),
      },
    ] as never);
    vi.spyOn(ConfigurationModel, "findAll").mockResolvedValue([] as never);
    const accounts = vi
      .spyOn(UserModel, "findAll")
      .mockResolvedValue([{ id: accountId, name: "Ada Admin" }] as never);

    const response = await new MicroServiceControlRepositoryImpl({
      docker: { socketPath: "/nonexistent/docker.sock" },
    }).queryAuditLogs(
      new RequestModel("tx", { serviceName: "variamos_ms_notifications" }),
    );

    // Only an identifier is looked up: the column refuses anything else
    expect(accounts).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: [accountId] } }),
    );
    expect(response.data?.[0]?.performedByName).toBe("Ada Admin");
    expect(response.data?.[1]?.performedByName).toBeUndefined();
  });

  it("looks no account up when no row holds an identifier", async () => {
    vi.spyOn(MicroServiceAuditLogModel, "findAll").mockResolvedValue([
      {
        id: 1,
        serviceName: "variamos_ms_notifications",
        actionType: "START",
        details: {},
        performedBy: "unknown",
        createdAt: new Date(),
      },
    ] as never);
    vi.spyOn(ConfigurationModel, "findAll").mockResolvedValue([] as never);
    const accounts = vi.spyOn(UserModel, "findAll");

    await new MicroServiceControlRepositoryImpl({
      docker: { socketPath: "/nonexistent/docker.sock" },
    }).queryAuditLogs(
      new RequestModel("tx", { serviceName: "variamos_ms_notifications" }),
    );

    expect(accounts).not.toHaveBeenCalled();
  });
});
