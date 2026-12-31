/**
 * Writes the operation logs of the domain. Implemented over the structured JSON
 * logger in Infrastructure and given to each use case by the composition root.
 */
export interface ILogger {
  info(content: unknown): void;
  warn(content: unknown): void;
  err(content: unknown): void;
}
