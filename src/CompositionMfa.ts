import EnvVars from "#src/common/EnvVars.js";
import { MailServiceInstance } from "./CompositionAdapters.js";
import {
  AccountPasswordServiceInstance,
  ConfigurationRepositoryInstance,
  UserRepositoriesInstance,
  WatchedActivityJournal,
} from "./CompositionRepositories.js";
import { TrustedDeviceRepositoryImpl } from "./DataProviders/Mfa/TrustedDeviceRepository.js";
import { UserMfaRepositoryImpl } from "./DataProviders/Mfa/UserMfaRepository.js";
import { MfaEmailCodes } from "./Domain/Mfa/Service/MfaEmailCodes.js";
import { MfaProofService } from "./Domain/Mfa/Service/MfaProofService.js";
import { PendingMfaSignIns } from "./Domain/Mfa/Service/PendingMfaSignIns.js";
import { MfaResetUseCase } from "./Domain/Mfa/UseCase/MfaResetUseCase.js";
import { MfaSignInUseCase } from "./Domain/Mfa/UseCase/MfaSignInUseCase.js";
import { TrustedDeviceUseCase } from "./Domain/Mfa/UseCase/TrustedDeviceUseCase.js";
import { UserMfaUseCase } from "./Domain/Mfa/UseCase/UserMfaUseCase.js";
import type { BaseRouterDependencies } from "./EntryPoints/index.js";
import { JsonLogger } from "./Infrastructure/Logging/JsonLogger.js";
import {
  AesGcmSecretCipher,
  parseEncryptionKey,
} from "./Infrastructure/Security/AesGcmSecretCipher.js";
import VARIAMOS_ORM, { DB_SCHEMA } from "./Infrastructure/VariamosORM.js";

/*
 * The use cases of the second factor, made once (moved out of
 * CompositionRoot with AUTH-06, which added the mailed proof).
 */

// Two-factor authentication (SPC-2026-10-17-001); off without a valid key
// (a malformed key is reported, or stops production: checkSecrets)
const mfaEncryptionKey = parseEncryptionKey(
  EnvVars.Auth.APP.MFA_ENCRYPTION_KEY,
);
const userMfaRepository = new UserMfaRepositoryImpl(VARIAMOS_ORM, DB_SCHEMA);
const mfaSecretCipher = new AesGcmSecretCipher(mfaEncryptionKey);
const pendingMfaSignIns = new PendingMfaSignIns();
const mfaEmailCodes = new MfaEmailCodes();

/** Drops every in-memory MFA challenge and email proof code for an account. */
export const revokePendingMfaForUser = (userId: string): void => {
  pendingMfaSignIns.removeForUser(userId);
  mfaEmailCodes.withdraw(userId);
};

const productionUserMfaUseCase = new UserMfaUseCase({
  mfaRepository: userMfaRepository,
  // The password, or a mailed code for an account without one
  proof: new MfaProofService({
    accounts: UserRepositoriesInstance.signIn,
    passwordCheck: AccountPasswordServiceInstance,
    codes: mfaEmailCodes,
    mailService: MailServiceInstance,
    sessions: UserRepositoriesInstance.sessions,
    logger: JsonLogger,
  }),
  cipher: mfaSecretCipher,
  sessions: UserRepositoriesInstance.sessions,
  revokePendingMfa: revokePendingMfaForUser,
  logger: JsonLogger,
});
// Browsers where the user chose not to be asked the code
const productionTrustedDeviceUseCase = new TrustedDeviceUseCase(
  new TrustedDeviceRepositoryImpl(VARIAMOS_ORM, DB_SCHEMA),
  ConfigurationRepositoryInstance,
  JsonLogger,
);
// The code asked after the password, for accounts with a second factor
const productionMfaSignInUseCase = new MfaSignInUseCase({
  mfaRepository: userMfaRepository,
  mfaUseCase: productionUserMfaUseCase,
  cipher: mfaSecretCipher,
  pending: pendingMfaSignIns,
  trustedDevices: productionTrustedDeviceUseCase,
  sessions: UserRepositoriesInstance.sessions,
  logger: JsonLogger,
});
// An administrator turns off the second factor of an account that lost it
const productionMfaResetUseCase = new MfaResetUseCase({
  mfaRepository: userMfaRepository,
  userRepository: UserRepositoriesInstance.accounts,
  mailService: MailServiceInstance,
  sessions: UserRepositoriesInstance.sessions,
  revokePendingMfa: revokePendingMfaForUser,
  journal: WatchedActivityJournal,
  logger: JsonLogger,
});

export const MfaUseCasesInstance: BaseRouterDependencies["mfa"] = {
  user: productionUserMfaUseCase,
  signIn: productionMfaSignInUseCase,
  reset: productionMfaResetUseCase,
  trustedDevices: productionTrustedDeviceUseCase,
};
