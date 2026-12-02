import { z } from "zod";
import { GUEST_SECRET_MAX } from "#src/Domain/User/Entity/GuestSecret.js";
import { TIME_ZONE_MAX } from "#src/Domain/User/Entity/UserPreferences.js";
import { EMAIL_MAX, NAME_MAX, SECRET_MAX, text } from "./requestBody.js";

// Bodies of the authentication routes (EV-97 lot 6a). Business rules stay
// in the domain: these schemas only refuse a wrong type or an oversized value

export const signInBody = z.object({
  email: text(EMAIL_MAX),
  password: text(SECRET_MAX),
});

export const signInMfaBody = z.object({
  code: text(SECRET_MAX),
  // Only true trusts the browser; any other value signs in without it
  rememberDevice: z.unknown().optional(),
});

export const signUpBody = z.object({
  name: text(NAME_MAX),
  email: text(EMAIL_MAX),
  password: text(SECRET_MAX),
  passwordConfirmation: text(SECRET_MAX),
});

// A Google ID token is a signed JWT of one to two kilobytes
export const googleCallbackBody = z.object({
  credential: text(8192),
  // Random value Google also sets in a cookie of our domain (redirect mode)
  g_csrf_token: text(256).optional(),
});

export const personalInformationBody = z.object({
  countryCode: z.string().max(16).nullable().optional(),
});

// The country of the browser's time zone, for an account without one (EV-90)
export const defaultCountryBody = z.object({
  countryCode: text(16),
});

// An IANA time zone, or null for the browser's (EV-115 lot C)
export const preferencesBody = z.object({
  timeZone: z.string().max(TIME_ZONE_MAX).nullable(),
});

export const passwordUpdateBody = z.object({
  currentPassword: text(SECRET_MAX),
  newPassword: text(SECRET_MAX),
  passwordConfirmation: text(SECRET_MAX),
});

// The guest kept by the browser, with the secret the admin handed to it
// (EV-146, SEC-14). Null, missing or empty: a new guest. An identifier is a
// UUID, read in lowercase (AUTH-11).
const emptyAsNull = (value: unknown) => (value === "" ? null : value);
export const guestSignInBody = z.object({
  guestId: z
    .preprocess(emptyAsNull, z.uuid().nullish())
    .transform((id) => id?.toLowerCase() ?? null),
  guestSecret: z
    .preprocess(emptyAsNull, z.string().max(GUEST_SECRET_MAX).nullish())
    .transform((secret) => secret ?? null),
});

export const redirectBody = z.object({
  url: text(2048),
});

export const forgotPasswordBody = z.object({
  email: text(EMAIL_MAX),
});

export const verifyTokenBody = z.object({
  token: text(SECRET_MAX),
});

export const resetPasswordBody = z.object({
  token: text(SECRET_MAX),
  password: text(SECRET_MAX),
});
