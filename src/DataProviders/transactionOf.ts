import { AsyncLocalStorage } from "node:async_hooks";
import type { Sequelize, Transaction } from "sequelize";
import logger from "#src/common/logger.js";
import type { TransactionScope } from "#src/Domain/Core/Entity/TransactionScope.js";
import { errorMessage } from "#src/Domain/Core/Error/errorMessage.js";

interface ActiveTransaction {
  sequelize: Sequelize;
  transaction: Transaction;
}

const activeTransaction = new AsyncLocalStorage<ActiveTransaction>();

/** A Sequelize transaction handed to the domain. */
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
 * Runs `work` with `transaction` bound to the current async context so
 * repositories on the same Sequelize instance join it automatically.
 */
export const runWithTransaction = <T>(
  sequelize: Sequelize,
  transaction: Transaction,
  work: () => Promise<T>,
): Promise<T> => activeTransaction.run({ sequelize, transaction }, work);

/**
 * The Sequelize transaction behind an explicit scope, or the active ambient
 * transaction on the same Sequelize instance when no scope is passed.
 */
export const transactionOf = (
  scope?: TransactionScope,
  sequelize?: Sequelize,
): Transaction | undefined => {
  if (scope instanceof SequelizeTransactionScope) return scope.transaction;
  const current = activeTransaction.getStore();
  if (!current) return undefined;
  return !sequelize || current.sequelize === sequelize
    ? current.transaction
    : undefined;
};

/**
 * Runs `work` inside a Sequelize transaction, using a nested transaction when
 * an ambient or explicit transaction is already active on `sequelize`.
 */
export const withTransaction = <T>(
  sequelize: Sequelize,
  work: (transaction: Transaction) => Promise<T>,
  scope?: TransactionScope,
): Promise<T> => {
  const parent = transactionOf(scope, sequelize);
  return parent
    ? sequelize.transaction({ transaction: parent }, work)
    : sequelize.transaction(work);
};

/**
 * Runs `work` in a nested transaction when a transaction is already active on
 * `sequelize` (so a caught constraint error cannot abort the outer transaction),
 * or directly without a transaction otherwise.
 */
export const withNestedTransactionIfActive = <T>(
  sequelize: Sequelize,
  work: (transaction?: Transaction) => Promise<T>,
): Promise<T> => {
  const parent = transactionOf(undefined, sequelize);
  return parent
    ? sequelize.transaction({ transaction: parent }, (nested) => work(nested))
    : work(undefined);
};
