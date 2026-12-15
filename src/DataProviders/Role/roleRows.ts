import logger from "#src/common/logger.js";
import {
  type RoleListItem,
  roleListItemOf,
  type StoredRoleRow,
} from "#src/Domain/Role/Entity/RoleListItem.js";

/**
 * The list item of a stored role, with a warning when its name is outside
 * the rule of Role: the list shows it instead of failing (EV-94 V3c). A role
 * name is no personal data; JSON keeps a stored line break out of the log.
 */
export const listedRole = (row: StoredRoleRow): RoleListItem => {
  const item = roleListItemOf(row);
  if (!item.nameValid) {
    logger.warn(
      `[roles] role ${String(item.id)} has a name the rule of roles refuses: ${JSON.stringify(item.name)}`,
    );
  }
  return item;
};
