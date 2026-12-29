// Sequelize connects only on the first query: building it opens nothing
describe("VariamosORM", () => {
  afterEach(() => {
    vi.resetModules();
  });

  const loadOrm = async () =>
    (await import("#src/Infrastructure/VariamosORM.js")).default;

  it("connects on the port given by DB_PORT (EV-79)", async () => {
    vi.stubEnv("DB_PORT", "6543");
    vi.resetModules();

    expect((await loadOrm()).config.port).toBe(6543);
  });

  it("connects on 5432 when DB_PORT is not set", async () => {
    vi.stubEnv("DB_PORT", undefined);
    vi.resetModules();

    expect((await loadOrm()).config.port).toBe(5432);
  });

  const loadMigrationOrm = async (user: string, password: string) => {
    vi.stubEnv("DB_USER", "service");
    vi.stubEnv("DB_HOST", "db");
    vi.stubEnv("DB_DATABASE", "the-database");
    vi.stubEnv("DB_MIGRATION_USER", user);
    vi.stubEnv("DB_MIGRATION_PASSWORD", password);
    vi.resetModules();
    const orm = await import("#src/Infrastructure/VariamosORM.js");
    return { service: orm.default, migration: orm.createMigrationOrm() };
  };

  it("signs in to the same database as the migration account (EV-69)", async () => {
    const { service, migration } = await loadMigrationOrm("migrator", "word");

    expect(migration?.config).toMatchObject({
      username: "migrator",
      password: "word",
      host: "db",
      database: "the-database",
    });
    expect(
      (migration as unknown as { options?: { pool?: unknown } })?.options?.pool,
    ).toMatchObject({ max: 2, min: 0 });
    expect(service.config.username).toBe("service");
  });

  it.each([
    ["", ""],
    ["migrator", ""],
    ["", "word"],
  ])("has no migration account with %j and %j", async (user, password) => {
    expect((await loadMigrationOrm(user, password)).migration).toBeNull();
  });
});
