/**
 * A database transaction as the domain sees it (INF-06). A repository
 * opens it and hands it to the use case, which passes it to the other
 * repositories: their writes are then validated together, or not at all.
 * What must only happen once they are (an event, a notification) waits for
 * the commit; such a task never fails the transaction.
 */
export interface TransactionScope {
  afterCommit(task: () => void | Promise<void>): void;
}
