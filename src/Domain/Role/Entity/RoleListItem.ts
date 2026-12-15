import type { Nullable } from "#src/Domain/Core/Entity/Nullable.js";
import { Role } from "./Role.js";

/**
 * A role as the lists show it (EV-94 V3c, as EV-29 for the accounts). The
 * lists read what is stored and never refuse a row: one name stored outside
 * the rule of Role used to fail the whole list with a 500. Such a name is
 * shown as stored and flagged, so that the administrator sees it and can
 * rename the role. Writing stays strict: this is not a Role, and nothing is
 * saved from it.
 */
export interface RoleListItem {
  id: Nullable<number>;
  name: string;
  /** False when the stored name would be refused today. */
  nameValid: boolean;
}

/** A stored role row, as the database gives it. */
export interface StoredRoleRow {
  id?: Nullable<number>;
  name: string | null;
}

/** The list item of a stored row: its name as stored, never changed. */
export const roleListItemOf = (row: StoredRoleRow): RoleListItem => ({
  id: row.id ?? null,
  name: row.name ?? "",
  nameValid: Role.isValidName(row.name),
});
