import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  // "variamos-dev" selects the src/ targets of the package.json "imports" field (#src/*).
  // Vitest runs test code through the SSR pipeline, which uses ssr.resolve.conditions;
  // without it, #src/* falls back to the default target dist/ (absent on a clean checkout).
  resolve: {
    conditions: ["variamos-dev"],
  },
  ssr: {
    resolve: {
      conditions: ["variamos-dev"],
    },
  },
  test: {
    globals: true,
    environment: "node",
    setupFiles: ["./vitest.setup.ts"],
    // Variables and globals stubbed by vi.stubEnv and vi.stubGlobal come back
    // after each test, whatever the test does (EV-53)
    unstubEnvs: true,
    unstubGlobals: true,
    // Files and tests run in a random order (EV-94, ADR-0157): a test that
    // counts on what another one left fails. The run prints its seed at the
    // top ("Running tests with seed"); `npm test -- --sequence.seed=N`
    // runs that order again, to find the cause and repair it.
    sequence: { shuffle: true },
    exclude: [...configDefaults.exclude, "**/dist/**", "**/.stryker-tmp/**"],
    coverage: {
      provider: "v8",
      include: [
        "src/Domain/**/*.ts",
        "src/EntryPoints/**/*.ts",
        // The SQL, the migrations, the sockets, the shutdown and the
        // configuration, tested on PostgreSQL in CI (EV-148, INF-05)
        "src/DataProviders/**/*.ts",
        "src/Infrastructure/**/*.ts",
        "src/common/**/*.ts",
        "src/server.ts",
        "src/webSettings.ts",
      ],
      // The wiring of the process, run by nothing but the start
      exclude: ["src/EntryPoints/index.ts", "src/**/*.d.ts"],
      // lcov for SonarCloud, beside the reports of Vitest by default
      reporter: ["text", "html", "clover", "json", "lcov"],
      // Each perimeter has its own thresholds: Vitest counts every file into
      // the global ones. Raise them, never lower them (T-17).
      thresholds: {
        // Just under the measure, as in CI (2026-10-23:
        // 98.26 / 92.39 / 99.09 / 98.45)
        "src/{Domain,EntryPoints}/**": {
          statements: 97,
          branches: 91,
          functions: 98,
          lines: 97,
        },
        // Just under the measure with PostgreSQL (2026-12-04:
        // 81.72 / 75.20 / 89.91 / 81.61). Without it the database tests
        // are skipped, so these only apply when it is given.
        ...(process.env.MIGRATIONS_TEST_DATABASE_URL
          ? {
              "src/{DataProviders,Infrastructure,common}/**": {
                statements: 81,
                branches: 75,
                functions: 89,
                lines: 81,
              },
            }
          : {}),
      },
    },
  },
});
