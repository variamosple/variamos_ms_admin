# Backend Testing & Mutation Guide (variamos_ms_admin)

This guide provides developers with the essential principles, standards, and commands to maintain the quality and robustness of the backend test suite, including our mutation testing framework (Stryker).

---

## Testing Architecture

`npm test` is the only command that runs the whole suite. The two commands below split it in two parts that, together, run every test file:

1. **Unit Tests (Domain Layer)**:
   - Focus on business rules and core entities (`src/Domain`).
   - Mock all database and network interactions.
   - Tests must run fast and have high assertions accuracy.
   - *Command*: `npm run test:unit`

2. **Integration Tests (everything outside `src/Domain`)**:
   - Validate HTTP API endpoints and controllers (`src/EntryPoints`), with `supertest`.
   - Validate the repositories, the migrations, the jobs, the sockets, the shutdown and the configuration (`src/DataProviders`, `src/Infrastructure`, `src/common` and the files at the root of `src`).
   - *Command*: `npm run test:integration`

### Random order

The files and the tests run in a random order (`sequence.shuffle` in `vitest.config.ts`, EV-94, ADR-0157). Each run draws a seed and prints it at the top, locally as in the CI log of the test step:

```text
Running tests with seed "1765912345678"
```

A test that fails in one order and passes in another counts on what another test left. Run that order again with its seed, find the state it reads, and repair it (a `beforeEach`, a mock reset, a schema of its own). Do not run the suite again until it passes, and do not take the test out of the random order.

```shell
npm test -- --sequence.seed=1765912345678
```

### Database tests

The `*.integration.test.ts` files run on a real PostgreSQL, the version of production, and are skipped without one. Start a disposable database and give its address:

```shell
docker run -d --rm --name admin-test-pg -e POSTGRES_PASSWORD=pg -p 127.0.0.1:55432:5432 postgres:18.7-trixie@sha256:64c8b0d31e4ab6ea665e8426ea406a94bf52de3c05b3a4a8bf713704eefa9328 -c fsync=off -c synchronous_commit=off -c full_page_writes=off
MIGRATIONS_TEST_DATABASE_URL=postgres://postgres:pg@localhost:55432/postgres npm test
```

The three settings stop the database from waiting for the disk at each commit: it is thrown away after the run, so nothing is lost. Since migration 0039, each full run of the migrations builds its indexes `CONCURRENTLY`, several transactions each (ADR-0114). On a disk where a sync is slow (a laptop, a copy-on-write file system), the tests of `Migrator.integration.test.ts` went past their 5 seconds, at random. With these settings the whole suite passes in one run (EV-162).

The CI always runs them.

Each Vitest worker runs its database files in a database of its own on that server, named after the one given with `_worker_` and the number of the worker (`postgres_worker_1`, …). It is created at the first file of the worker and kept for the next run; each file drops and creates its own schema (`vitest.setup.ts`). A full run of the migrations builds indexes `CONCURRENTLY`, which waits for every transaction of the database: with one database for all the workers, it waited for the files of the others and went past the 5 seconds of a test (EV-94).

A test never counts on what another test left: in a database file, a `beforeEach` empties the tables the file writes in, or the test builds a schema of its own. The append-only journals refuse `DELETE` and `TRUNCATE`; their tests empty them with the guard set aside for that statement only (`ALTER TABLE … DISABLE TRIGGER USER`, by the owner of the table).

`modelSchema.integration.test.ts` checks that every Sequelize model finds its table and its columns, with their type and nullability, after the migrations. It runs twice: on an empty schema for the tables the migrations create, and on `fixtures/production-schema-2026-12-13.sql` for all of them. That file is the structure of the admin tables in production after migration 0045, with the history of the migrations, so only the migrations written since then run, as in production. A column added to a model without a migration fails there. Write the migration rather than changing the fixture. Read the fixture again from the copy of the development kit only when production changes outside the migrations of the admin. Its header gives the `pg_dump` command.

### Real end-to-end tests

The real e2e of `VariaMosAdmin` (its frontend and every service in Docker) runs in the `Real E2E` check of a pull request whose change reaches the image of the service: `src` outside the tests and fixtures, the dependencies, the `Dockerfile` or the build (`.github/workflows/e2e-real.yml`). Every pull request to `main` gets the `Real E2E` check: when no file of the image changes, the e2e is skipped and the check succeeds at once, so that it can be required. It builds this pull request's commit; `variamos_ms_notifications` comes from its branch of the same name when it exists, else from `main`. To run it on any branch, for instance one with only tests: `gh workflow run e2e.yml --repo variamosple/VariaMosAdmin -f admin_ref=BRANCH`.

---

## Mutation Testing with Stryker

Unlike traditional code coverage (which only measures if a line of code is *executed*), **Mutation Testing** evaluates if your test assertions are actually *effective*.

### How it works:
Stryker injects small modifications ("mutants") into your source code (e.g., changing `>` to `>=`, `&&` to `||`, or deleting function calls). It then runs your tests.
- **Killed mutant**: A test failed because of the modification. This is the **desired result** (your tests are validating the behavior).
- **Survived mutant**: All tests passed despite the code modification. This indicates a **testing gap** (missing assertions or untested logic).

### Stryker Configuration & Critical Mutants:
- **Domain Logic (`npm run stryker:domain`)**: We require near-zero surviving mutants in the core `Domain` layer.
- **Critical Mutants** to watch out for:
  - **Logical boundaries**: Mutants changing access control checks (e.g., bypassing `isAdmin` status) or validation logic.
  - **Data mutation omissions**: Mutants where an update state line is deleted or bypassed, but the test still passes because it only asserts the HTTP status code rather than the database state.
  - **Math operations**: Mutants altering calculation logic.

### What the Domain partition leaves out

`stryker.domain.config.json` mutates every file of `src/Domain`, entities included: they hold the rules of the domain (formats, bounds, statuses). It leaves out only the test files and the files below, which hold types and nothing that runs, so they give no mutant to measure:

| File | Why it is left out |
|---|---|
| `src/Domain/Core/Entity/Nullable.ts` | A type alias. |
| `src/Domain/Core/Entity/TransactionScope.ts` | An interface, implemented by the data providers. |
| `src/Domain/Menu/Entity/Menu.ts` | Interfaces of the menu. |
| `src/Domain/Metrics/Entity/MetricsPeriod.ts` | An interface. |
| `src/Domain/MicroService/Entity/ServiceDefinition.ts` | An interface. |
| `src/Domain/User/Entity/MyAccount.ts` | An interface. |
| `src/Domain/User/Entity/SingInResponse.ts` | An interface. |

A file that gains code that runs leaves this list. Any other file stays mutated, even a plain data holder: Stryker then checks that its fields are kept.

---

## Helpful Commands

- **Run all unit & integration tests**:
  ```bash
  npm run test
  ```
- **Run the suite again in the order of a failed run** (its seed is at the top of the run):
  ```bash
  npm test -- --sequence.seed=SEED
  ```
- **Run tests with coverage**:
  ```bash
  npm run test:coverage
  ```
- **Run Stryker mutation tests on Domain**:
  ```bash
  npm run stryker:domain
  ```
- **Run Stryker mutation tests on EntryPoints**:
  ```bash
  npm run stryker:entrypoints
  ```
