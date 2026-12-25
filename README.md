# VariaMos Admin Microservice

<!-- The start of every RSA private key, in the example below -->
<!-- cspell:ignore IBAAKCAQ -->

## How to Run

### Prerequisites

- Node.js 26 (`.nvmrc`, `.mise.toml`)
- PostgreSQL database

### Configuration

1. **Create Public and Private Keys for Session Management:**

   - Generate a private key:
     ```shell
     openssl genpkey -algorithm RSA -out jwtRS256.key -pkeyopt rsa_keygen_bits:4096
     ```
   - Generate a public key:
     ```shell
     openssl rsa -in jwtRS256.key -pubout -out jwtRS256.key.pub
     ```

2. **Initialize Environment Variables for Development:**

   - Copy `./env/development.env.example` to `./env/development.env`, which git ignores, and fill it in.
   - Keep `CORS_ALLOWED_ORIGINS` set to the address of the local interface (`http://localhost:3000`): it lists the exact origins allowed to call the API, and without it the browser gets a CORS refusal on every call.
   - Set the `VARIAMOS_PRIVATE_KEY_PATH` in `./env/development.env`:
     ```env
     VARIAMOS_PRIVATE_KEY_PATH=./jwtRS256.key
     ```
   - Set the `VARIAMOS_PUBLIC_KEY_PATH` in `./env/development.env`:
     ```env
     VARIAMOS_PUBLIC_KEY_PATH=./jwtRS256.key.pub
     ```

3. **Configure SMTP Variables for Emails (Optional for Dev):**
   
   Configure the following environment variables in `./env/development.env` (or let them blank to simulate emails in console logs):
   - `SMTP_HOST`: Host address of the SMTP server.
   - `SMTP_PORT`: SMTP port (e.g., 587 for TLS, 465 for SSL).
   - `SMTP_USER`: SMTP username or authentication email.
   - `SMTP_PASSWORD`: SMTP authentication password.
   - `SMTP_FROM`: Sender name and address (e.g., `"VariaMos" <noreply@variamos.com>`).

4. **Configure GitHub Integration (GitHub App):**

   To allow the microservice to synchronize issues and manage bug reports on GitHub, define the following variables in your `.env` files. The GitHub App is the only way to publish: there is no personal token fallback, and when the App is not configured or fails, a publication is refused with its message and can be made again later (ADR-0141).
   - `GITHUB_MANAGED_REPOS`: A comma-separated list of GitHub repositories (e.g. `owner/repo-name`) to monitor.
   - `GITHUB_APP_ID`: The App ID of your GitHub App bot.
   - `GITHUB_PRIVATE_KEY_PATH`: The path of the `.pem` file of your GitHub App private key, as downloaded from GitHub, the only way to give the key. Keep the file out of the repository (`*.pem` is ignored) and readable by the service only (mode `600`). The key is read once when the service starts; in production, a path that names no file, a file that cannot be read or that holds no private key stops the start, with a message that names the variable, never the key nor the path. `GITHUB_PRIVATE_KEY`, the key itself on one line, is no longer read: when it is still set, the start logs a warning to remove it.

5. **Install Dependencies:**

   - Run the following command:
     ```shell
     npm install
     ```

### Running the Application

- To run the application locally, use:
  ```shell
  npm run dev
  ```

### Generating a Docker Image

1. **Build the Docker Image:**

   - Ensure you are in the root folder and execute:
     ```shell
     docker build -t variamos/admin-ms .
     ```

### Running the Docker Image

1. **Create a Network:**

   - Execute the following command to create a network called `variamos`:
     ```shell
     docker network create variamos
     ```

2. **Run the Docker Image:**

   - Execute:
     ```shell
     docker run -d --name variamos-ms-admin --network variamos -p 4000:4000 --env-file ./env/docker.env -v full-path-to-app-config-files/docker-config:/mnt/app-config variamos/admin-ms:latest
     ```
   - Explanation of the command:

     - `-d`: Runs the container in detached mode, freeing the console after the container starts.
     - `--name variamos-ms-admin`: Names the container `variamos-ms-admin`.
     - `--network variamos`: Connects the container to the `variamos` network.
     - `-p 4000:4000`: Maps port `4000` on the host machine to port `4000` in the container. To use a different port, update the `PORT=` entry in the `./env/docker.env` file. If it does not exist, create `./env/docker.env` from `./env/development.env`.
     - `--env-file ./env/docker.env`: Loads environment variables from `./env/docker.env`.
     - `-v full-path-to-app-config-files/docker-config:/mnt/app-config`: Maps the `full-path-to-app-config-files/docker-config` folder to `/mnt/app-config`, replace it with your own folder, remember to use full path not relative. This is useful for providing private and public keys (`jwtRS256.key` and `jwtRS256.key.pub`). Create a copy of the `jwtRS256.key` and `jwtRS256.key.pub` keys in your `full-path-to-app-config-files` folder and update `./env/docker.env`:

       ```env
       VARIAMOS_PRIVATE_KEY_PATH=/mnt/app-config/jwtRS256.key
       VARIAMOS_PUBLIC_KEY_PATH=/mnt/app-config/jwtRS256.key.pub
       ```

     - `variamos/admin-ms:latest`: Specifies the Docker image to use, in this case, the latest image created with the name `variamos/admin-ms` using the `docker build` command.

### Working with a PostgreSQL Docker Container

If you are working locally with a PostgreSQL Docker container, you should update the database container network to use the `variamos` network you created in the previous steps. Use the following command:

```shell
docker network connect variamos <container-name>
```

Replace `<container-name>` with the name of your PostgreSQL container.

### Database schema and migrations

The tables of this service (bugs, configurations, password reset tokens, microservice monitoring) are created by versioned migrations in `src/Infrastructure/database/Migrations/`, run with [umzug](https://github.com/sequelize/umzug) before the server starts and recorded in `admin_migrations`. The server does not start if `DB_SCHEMA` is empty or a migration fails. Shared tables (`user`, `role`, `permission`…) are not managed here and must already exist.

`DB_MIGRATION_USER` and `DB_MIGRATION_PASSWORD` (optional, both or neither) name a second database account that applies the migrations, on the same host, database and schema; its connections are closed before the server listens. The account of the service then needs rights on the data only (`SELECT`, `INSERT`, `UPDATE`, `DELETE`), and the log says `migration(s) applied by the migration account`. Without them, `DB_USER` applies the migrations and must own the tables. In production, the server does not start with only one of the two.

The database says what it is through the setting `variamos.environment`: `production` on the production database, another value elsewhere (`development` in the development kit, `test` in the CI and the load tests). In production mode (`NODE_ENV=production`, the default of the image), the server does not start on a database without it; set it once with `ALTER DATABASE "VariamosDB" SET variamos.environment = 'test'`. Outside production, the server does not start on the database that says `production`, and migrates and runs its jobs only on a database of this machine or of the Compose project (it writes in the log which host it took for one); `ALLOW_AUTOMATIC_WRITES_ON_REMOTE_DATABASE=true` lifts these two rules on a workstation, not the first.

To change the schema, add a migration and append it to `ADMIN_MIGRATIONS` in `Migrator.ts`. Never use `Model.sync()`. The migration tests need a disposable PostgreSQL:

```shell
# With the development kit next to this repository (./kit test-db)
../variamos_dev_kit/kit test-db
MIGRATIONS_TEST_DATABASE_URL=$(../variamos_dev_kit/kit test-db url) npm test

# Or with any disposable PostgreSQL, that does not wait for the disk
# (README-tests.md says why)
docker run -d --rm -p 55432:5432 -e POSTGRES_PASSWORD=pg postgres:18.7-trixie@sha256:64c8b0d31e4ab6ea665e8426ea406a94bf52de3c05b3a4a8bf713704eefa9328 \
  -c fsync=off -c synchronous_commit=off -c full_page_writes=off
MIGRATIONS_TEST_DATABASE_URL=postgres://postgres:pg@localhost:55432/postgres npm test
```

The CI runs them on a PostgreSQL service, in the `coverage` job.

---

## Running it with the rest of the platform

The [development kit](https://github.com/variamosple/variamos_dev_kit) runs the whole platform locally with Docker, with a sanitized copy of the production database. Clone it next to this repository, then:

```bash
npm run kit       # build this repository and start the kit with it
npm run kit:stop  # stop the kit (its database is kept)
```

The service answers on `http://localhost:8090/variamos_ms_admin/`, the administration UI on `http://localhost:8090/variamos_admin/`. The kit is looked for next to this repository, or in `KIT_DIR`. `./kit build off <service>` in the kit goes back to the published image; `./kit doctor` checks the machine.

## Code Quality & Testing

We enforce strict quality control and clean architecture boundaries using several tooling scripts.

### Code Quality Checks

- **Linting & Formatting**: Analyze code syntax and auto-fix simple styling violations:
  ```shell
  npm run lint
  ```
- **Type Checking**: Validate TypeScript compilation without emitting output:
  ```shell
  npm run typecheck
  ```
- **Clean Architecture Boundaries**: Ensure proper dependency rules are followed between layers (Domain, Infrastructure, EntryPoints) using dependency-cruiser:
  ```shell
  npm run check-arch
  ```

### Testing Suite

*For detailed specifications, testing layers, and mutation testing guidelines, see the [Backend Testing & Mutation Guide](README-tests.md).*

- **Run Tests**: Execute the unit and integration test suite:
  ```shell
  npm run test
  ```
- **Run Tests with Coverage**: Generate HTML and terminal coverage reports:
  ```shell
  npm run test:coverage
  ```
- **Mutation Testing (Stryker)**: Validate the quality and robustness of your test assertions by injecting mutants into the code:
  - Run mutation tests on Domain Logic:
    ```shell
    npm run stryker:domain
    ```
  - Run mutation tests on EntryPoints:
    ```shell
    npm run stryker:entrypoints
    ```
