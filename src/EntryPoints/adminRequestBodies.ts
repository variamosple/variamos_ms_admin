import { z } from "zod";
import { CONFIGURATION_CATEGORIES } from "#src/Domain/Configuration/Entity/Configuration.js";
import {
  EMAIL_MAX,
  hasNullByte,
  NAME_MAX,
  numericId,
  optionalText,
  safeString,
} from "./requestBody.js";

// Bodies of the administration routes (EV-97 lot 6b). As for the
// authentication routes, the schemas refuse a wrong type or an oversized
// value; each route and the domain keep their own rules and messages

// The size of a GitHub issue body, where bug texts end up
const LONG_TEXT_MAX = 65_536;

// Bounds of the notification service (variamos_ms_notifications,
// SendNotificationDto): an account id is 1 to 100 characters (its
// recipient_id column), a text value at most 10,000 characters (NOT-04)
const ACCOUNT_ID_MAX = 100;
const NOTIFICATION_TEXT_MAX = 10_000;

const accountIds = z
  .array(
    z
      .string()
      .trim()
      .min(1)
      .max(ACCOUNT_ID_MAX)
      .refine((value) => !value.includes("\0"), "Invalid character."),
  )
  .max(10_000)
  .optional();

export const notificationAudienceBody = z.object({
  audience: optionalText(32),
  roles: z.array(safeString(NAME_MAX)).max(1_000).optional(),
  userIds: accountIds,
});

export const notificationDispatchBody = notificationAudienceBody.extend({
  title: optionalText(1_000),
  body: optionalText(NOTIFICATION_TEXT_MAX),
  // A UUID made by the interface for one message
  eventId: z.uuid().optional(),
  // The settings this message announces
  announces: z.array(safeString(NAME_MAX)).max(20).optional(),
});

const bugFields = {
  title: optionalText(1_000),
  description: optionalText(LONG_TEXT_MAX),
  priority: optionalText(32),
  category: optionalText(NAME_MAX),
  component: optionalText(NAME_MAX),
  githubRepo: optionalText(NAME_MAX),
};

export const bugCreateBody = z.object({
  ...bugFields,
  reporterEmail: optionalText(EMAIL_MAX),
});

export const bugStatusBody = z.object({
  ...bugFields,
  status: optionalText(32),
  comment: optionalText(LONG_TEXT_MAX),
});

export const bugNoteBody = z.object({
  body: optionalText(LONG_TEXT_MAX),
});

// The value types a configuration accepts; its own type is checked by the
// use case
const configurationValue = z.union([
  safeString(LONG_TEXT_MAX),
  z.number(),
  z.boolean(),
  z.array(safeString(LONG_TEXT_MAX)).max(1_000),
  z
    .record(z.string(), z.unknown())
    .refine((value) => !hasNullByte(value), "Invalid character."),
]);

export const configurationUpdateBody = z.object({
  value: configurationValue.optional(),
});

// A setting created from the screen (EV-18 lot C.3); the entity checks the
// key and that the value has the type
export const configurationCreateBody = z.object({
  key: optionalText(100),
  value: configurationValue.optional(),
  type: z.enum(["boolean", "string", "number", "array", "object"]).optional(),
  category: z.enum(CONFIGURATION_CATEGORIES).optional(),
  isSecret: z.boolean().optional(),
  environmentScope: z
    .enum(["all", "production", "development", "test"])
    .optional(),
  targetServices: z
    .array(
      z
        .string()
        .trim()
        .min(1)
        .max(50)
        .refine((value) => !value.includes("\0"), "Invalid character."),
    )
    .max(20)
    .optional(),
  description: optionalText(LONG_TEXT_MAX),
});

// A change planned for later (EV-115 lot B): an instant with its offset
export const scheduledChangeBody = z.object({
  key: optionalText(100),
  value: configurationValue.optional(),
  dueAt: z.iso.datetime({ offset: true }).optional(),
});

export const microServiceCheckBody = z.object({
  serviceName: optionalText(NAME_MAX),
});

export const microServiceConfigurationBody = z.object({
  value: optionalText(LONG_TEXT_MAX),
});

export const nameBody = z.object({
  name: optionalText(NAME_MAX),
});

export const rolePermissionBody = z.object({
  permissionId: numericId,
});

export const userRoleBody = z.object({
  roleId: numericId,
});

// The size of page_visit.page_id: a longer page was refused by the base
const PAGE_ID_MAX = 48;

export const visitBody = z.object({
  pageId: optionalText(PAGE_ID_MAX),
});

// The second factor (DOC-26): a password or a code as typed, never trimmed,
// not blank and at most 128 characters
const MFA_INPUT_MAX = 128;
const mfaInput = safeString(MFA_INPUT_MAX).refine(
  (value) => value.trim() !== "",
);

// The proof before the factor changes: the password, or for an account
// without one the code mailed to it (AUTH-06); exactly one of the two
const mfaProofFields = {
  password: mfaInput.optional(),
  emailCode: mfaInput.optional(),
};
const oneProof = (body: { password?: string; emailCode?: string }) =>
  (body.password === undefined) !== (body.emailCode === undefined);
const ONE_PROOF = { message: "Give the password or the email code." };

export const mfaProofBody = z
  .object(mfaProofFields)
  .refine(oneProof, ONE_PROOF);

export const mfaCodeBody = z.object({ code: mfaInput });

export const mfaDisableBody = z
  .object({ ...mfaProofFields, code: mfaInput })
  .refine(oneProof, ONE_PROOF);

export const mfaEmailCodeBody = z.object({
  purpose: z.enum(["enrollment", "disable"]),
});

// The accounts a bug is assigned to (DOC-26); an empty list leaves it to nobody
export const bugAssigneesBody = z.object({
  userIds: z
    .array(
      z
        .string()
        .min(1)
        .max(NAME_MAX)
        .refine((value) => !value.includes("\0"), "Invalid character."),
    )
    .max(100),
});
