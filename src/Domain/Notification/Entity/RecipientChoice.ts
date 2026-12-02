/**
 * What the sender of a notification sees of an account to choose it as a
 * recipient (FEA-11): no more than needed to tell two accounts apart. The
 * page and the dispatch need only `admin::notifications::dispatch`, not the
 * management of the accounts (users::query).
 */
export interface RecipientUser {
  id: string;
  name: string;
  user: string;
  /** The address, masked: `an•••@example.org`. */
  email: string;
}

/** A role a notification can be sent to; the dispatch takes its name. */
export interface RecipientRole {
  id: number;
  name: string;
}

/** An account as the directory reads it, before it is shown. */
export interface RecipientAccount {
  id: string;
  name: string;
  user: string;
  email: string;
}

/** The search of the accounts a notification can reach. */
export interface RecipientSearch {
  /** Typed by the sender; matched in the name and the user name. */
  search: string | null;
  pageNumber: number;
  pageSize: number;
}

/** A page of the roles. */
export interface RecipientPage {
  pageNumber: number;
  pageSize: number;
}

const MASK = "•••";

/**
 * The address with its local part cut to its first two characters (one for
 * a local part of one or two), and the domain kept: enough to tell two
 * namesakes apart, not enough to write to them. Without `@`, the mask only.
 */
export const maskedEmail = (email: string): string => {
  const at = email.lastIndexOf("@");
  if (at <= 0) return MASK;
  const local = email.slice(0, at);
  const kept = local.length > 2 ? local.slice(0, 2) : local.slice(0, 1);
  return `${kept}${MASK}${email.slice(at)}`;
};

export const recipientUserOf = (account: RecipientAccount): RecipientUser => ({
  id: account.id,
  name: account.name,
  user: account.user,
  email: maskedEmail(account.email),
});
