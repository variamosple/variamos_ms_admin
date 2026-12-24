import { Sequelize } from "sequelize";
import EnvVars from "#src/common/EnvVars.js";
import logger from "#src/common/logger.js";
import { NodeEnvs } from "#src/common/misc.js";

// Generated SQL holds values written inline (e-mail addresses, identifiers):
// it is logged only in development, never in test or production.
const logSql =
  EnvVars.NodeEnv === NodeEnvs.Dev.valueOf()
    ? (sql: string) => logger.info(sql)
    : false;

const connectAs = (user: string, password: string): Sequelize =>
  new Sequelize(EnvVars.DB.DATABASE, user, password, {
    host: EnvVars.DB.HOST,
    // Read but ignored before EV-79 lot 3: the connection always used 5432
    port: EnvVars.DB.PORT,
    dialect: "postgres",
    logging: logSql,
    pool: {
      max: 20,
      min: 2,
      acquire: 10000,
      idle: 10000,
    },
    dialectOptions: {
      ssl: EnvVars.DB.SSL,
    },
    define: {
      charset: "utf8",
      collate: "utf8_general_ci",
      timestamps: true,
    },
  });

const VARIAMOS_ORM = connectAs(EnvVars.DB.USER, EnvVars.DB.PASSWORD);

/**
 * The same database, signed in as the account that applies the migrations;
 * null when none is set (EV-69). The caller closes it.
 */
export function createMigrationOrm(): Sequelize | null {
  const { MIGRATION_USER, MIGRATION_PASSWORD } = EnvVars.DB;
  return MIGRATION_USER && MIGRATION_PASSWORD
    ? connectAs(MIGRATION_USER, MIGRATION_PASSWORD)
    : null;
}
export const DB_SCHEMA = EnvVars.DB.SCHEMA;
export default VARIAMOS_ORM;
