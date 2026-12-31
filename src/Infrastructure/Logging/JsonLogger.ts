import logger from "#src/common/logger.js";
import type { ILogger } from "#src/Domain/Core/Service/ILogger.js";

/** Structured JSON logger behind the domain ILogger port. */
export const JsonLogger: ILogger = logger;
