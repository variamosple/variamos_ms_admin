import type { TransactionScope } from "#src/Domain/Core/Entity/TransactionScope.js";
import type { ActivityEntry } from "./ActivityEntry.js";

/**
 * Append-only journal of the administration operations. Recording never
 * fails the operation: an implementation logs its own errors.
 */
export interface IActivityJournal {
  /**
   * Within a scope, the line is written in the transaction: it is kept only
   * if the operation is, and its own failure does not undo the operation.
   */
  record(entry: ActivityEntry, scope?: TransactionScope): Promise<void>;
}
