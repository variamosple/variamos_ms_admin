/**
 * The LIKE pattern that finds `value` anywhere in a text, read literally:
 * `%`, `_` and `\` typed in a search match themselves, not any text (MET-17).
 * PostgreSQL takes `\` as the escape character of LIKE and ILIKE by default.
 */
export const likeOf = (value: string): string =>
  `%${value.replace(/[\\%_]/g, "\\$&")}%`;
