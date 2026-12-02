import type { Transaction } from "sequelize";
import logger from "#src/common/logger.js";
import type { TransactionScope } from "#src/Domain/Core/Entity/TransactionScope.js";
import { errorMessage } from "#src/Domain/Core/Error/errorMessage.js";

/** A Sequelize transaction handed to the domain (INF-06). */
class SequelizeTransactionScope implements TransactionScope {
  public constructor(public readonly transaction: Transaction) {}

  public afterCommit(task: () => void | Promise<void>): void {
    // A failed task is logged: the transaction is already committed
    this.transaction.afterCommit(async () => {
      try {
        await task();
      } catch (error) {
        logger.err(
          `[TRANSACTION] Task after commit failed: ${errorMessage(error)}`,
        );
      }
    });
  }
}

/** The scope the domain passes on for a transaction of the data layer. */
export const scopeOf = (transaction: Transaction): TransactionScope =>
  new SequelizeTransactionScope(transaction);

/**
 * The Sequelize transaction behind a scope the domain handed back; none
 * when the domain passed no scope, or one this layer did not open.
 */
export const transactionOf = (
  scope: TransactionScope | undefined,
): Transaction | undefined =>
  scope instanceof SequelizeTransactionScope ? scope.transaction : undefined;
