import { QueryTypes, Sequelize } from "sequelize";
import { afterAll, vi } from "vitest";
import VARIAMOS_ORM from "./src/Infrastructure/VariamosORM.js";

/**
 * Each worker of Vitest runs its database files in a database of its own
 * (EV-94). A worker runs its files one after the other, so no file of
 * another worker holds a transaction open in its database: the indexes that
 * the migrations build CONCURRENTLY wait for every transaction of their
 * database, and so went past the time limit of a test when the files of the
 * other workers were writing (in any order, more often shuffled). The
 * database is created at the first file of the worker and kept for the next
 * run: each file drops and creates its own schema.
 */
const workerDatabaseUrl = async (serverUrl: string): Promise<string> => {
  const url = new URL(serverUrl);
  const name = `${url.pathname.slice(1) || "postgres"}_worker_${process.env.VITEST_POOL_ID ?? "1"}`;
  const server = new Sequelize(serverUrl, { logging: false });
  try {
    const found = await server.query(
      "SELECT 1 FROM pg_database WHERE datname = :name",
      { replacements: { name }, type: QueryTypes.SELECT },
    );
    if (found.length === 0) {
      await server
        .query(`CREATE DATABASE "${name}"`)
        // Created meanwhile by another run on the same server
        .catch((error: { parent?: { code?: string } }) => {
          if (error.parent?.code !== "42P04") throw error;
        });
    }
  } finally {
    await server.close();
  }
  url.pathname = `/${name}`;
  return url.toString();
};

// The address given to the run stays the one of the server; each file reads
// the database of its worker from MIGRATIONS_TEST_DATABASE_URL
const serverUrl =
  process.env.MIGRATIONS_TEST_SERVER_URL ??
  process.env.MIGRATIONS_TEST_DATABASE_URL;
if (serverUrl) {
  process.env.MIGRATIONS_TEST_SERVER_URL = serverUrl;
  process.env.MIGRATIONS_TEST_DATABASE_URL = await workerDatabaseUrl(serverUrl);
}

// Silence console logs and errors during test executions to keep output clean
vi.spyOn(console, "log").mockImplementation(() => {});
vi.spyOn(console, "error").mockImplementation(() => {});
vi.spyOn(console, "warn").mockImplementation(() => {});

// Mock jet-logger globally to prevent process.stdout writes during tests
vi.mock("jet-logger", () => ({
  info: vi.fn(),
  warn: vi.fn(),
  err: vi.fn(),
  imp: vi.fn(),
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    err: vi.fn(),
    imp: vi.fn(),
  },
}));

// Gracefully close ORM database connections after tests run to avoid open handle leaks
afterAll(async () => {
  if (VARIAMOS_ORM) {
    await VARIAMOS_ORM.close();
  }
});
