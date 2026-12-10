import type { UserFields } from "./User.js";

/**
 * The account of the signed-in user, as "My account" shows it: no roles nor
 * permissions (the session has them), and whether it has a password. An
 * account created through Google has none: it cannot change one it does not
 * know (EV-162 lot 3). Never the hash itself.
 */
export interface MyAccount extends Omit<UserFields, "roles" | "permissions"> {
  hasPassword: boolean;
}
