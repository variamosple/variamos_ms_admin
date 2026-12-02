import type {
  RecipientAccount,
  RecipientPage,
  RecipientRole,
  RecipientSearch,
} from "./Entity/RecipientChoice.js";

/** Rows of one page, and how many there are in all. */
export interface DirectoryPage<Row> {
  rows: Row[];
  total: number;
}

/** Accounts a notification can reach: active, enabled and not deleted. */
export interface INotificationRecipientDirectory {
  activeUserIds(): Promise<string[]>;
  /** Each account once, even when it holds several of the roles. */
  activeUserIdsWithRoles(roles: string[]): Promise<string[]>;
  /** The accounts of `ids` that are active, each once (NOT-04). */
  activeUserIdsAmong(ids: string[]): Promise<string[]>;
  /**
   * The active accounts whose name or user name holds the search, by name
   * (FEA-11). Not the address: the sender sees it masked only.
   */
  searchActiveUsers(
    search: RecipientSearch,
  ): Promise<DirectoryPage<RecipientAccount>>;
  /** The roles, by name (FEA-11). */
  roles(page: RecipientPage): Promise<DirectoryPage<RecipientRole>>;
}
