import crypto from "node:crypto";
import { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import { DomainError } from "#src/Domain/Core/Error/DomainError.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import { safeErrorSummary } from "#src/Domain/Core/Error/errorMessage.js";
import type { ILogger } from "#src/Domain/Core/Service/ILogger.js";
import type { IMailService } from "#src/Domain/Mail/IMailService.js";
import type { IGuestRoleRepository } from "#src/Domain/Role/Repository/IGuestRoleRepository.js";
import { refuseClosedAccount } from "#src/Domain/User/Entity/AccountAccess.js";
import type { Credentials } from "#src/Domain/User/Entity/Credentials.js";
import { Email } from "#src/Domain/User/Entity/Email.js";
import {
  decideGoogleSignIn,
  type GoogleAccountMatch,
  type GoogleProfile,
  signedInSinceCreation,
} from "#src/Domain/User/Entity/GoogleIdentity.js";
import type { GuestSignIn } from "#src/Domain/User/Entity/GuestSecret.js";
import { User } from "#src/Domain/User/Entity/User.js";
import { UserRegistration } from "#src/Domain/User/Entity/UserRegistration.js";
import type {
  IUserSignInRepository,
  PasswordAccount,
} from "#src/Domain/User/IUserSignInRepository.js";
import type { IGuestSecretRepository } from "#src/Domain/User/Repository/IGuestSecretRepository.js";
import type { AccountPasswordService } from "#src/Domain/User/Service/AccountPasswordService.js";
import { GuestSecretService } from "#src/Domain/User/Service/GuestSecretService.js";
import {
  checkNewPassword,
  DEFAULT_PASSWORD_POLICY_PROVIDER,
  type IPasswordPolicyProvider,
} from "#src/Domain/User/Service/PasswordPolicyService.js";

/** A sign-up as the form sends it, checked once, here (EV-98). */
export interface SignUpData {
  name: string;
  email: string;
  password: string;
  passwordConfirmation: string;
}

/** What the sign-in and sign-up of an account use. */
export interface UserAuthUseCaseDependencies {
  userRepository: IUserSignInRepository;
  roleRepository: IGuestRoleRepository;
  /** The secrets handed to the guests (EV-146, SEC-14). */
  guestSecrets: IGuestSecretRepository;
  logger: ILogger;
  mailService: Pick<IMailService, "sendExistingAccountMail">;
  config: UserAuthUseCaseConfig;
  accountPasswords: Pick<
    AccountPasswordService,
    "accountOpenedBy" | "rehashIfOutdated"
  >;
  passwordPolicy?: IPasswordPolicyProvider;
}

/** Where the notice to the owner of a taken address points. */
export interface UserAuthUseCaseConfig {
  adminHomeUri: string;
}

export class UserAuthUseCase {
  private readonly userRepository: IUserSignInRepository;
  private readonly roleRepository: IGuestRoleRepository;
  private readonly guests: GuestSecretService;
  private readonly logger: ILogger;
  private readonly mailService: Pick<IMailService, "sendExistingAccountMail">;
  private readonly config: UserAuthUseCaseConfig;
  private readonly accountPasswords: Pick<
    AccountPasswordService,
    "accountOpenedBy" | "rehashIfOutdated"
  >;
  private readonly passwordPolicy: IPasswordPolicyProvider;

  public constructor(dependencies: UserAuthUseCaseDependencies) {
    const {
      userRepository,
      roleRepository,
      guestSecrets,
      logger,
      mailService,
      config,
      accountPasswords,
      passwordPolicy = DEFAULT_PASSWORD_POLICY_PROVIDER,
    } = dependencies;
    this.userRepository = userRepository;
    this.roleRepository = roleRepository;
    this.guests = new GuestSecretService(guestSecrets, logger);
    this.logger = logger;
    this.mailService = mailService;
    this.config = config;
    this.accountPasswords = accountPasswords;
    this.passwordPolicy = passwordPolicy;
  }

  /**
   * Registers an account. A taken address gets the same answer as a free
   * one, so that the form does not reveal who has an account; its owner
   * hears of it by mail.
   */
  public async signUp(
    request: RequestModel<SignUpData>,
  ): Promise<ResponseModel<User>> {
    const response = new ResponseModel<User>(request.transactionId);
    const data = request.data;

    if (!data) {
      return response.withErrorPromise(
        DomainErrorCodes.INVALID_INPUT,
        "Full name, Email and password, and password confirmation are required.",
      );
    }
    let registration: UserRegistration;
    try {
      // The address, the password, the name, then the confirmation: the
      // order, and so the message, the form has always received
      registration = new UserRegistration(
        data.name,
        data.email,
        data.password,
        data.passwordConfirmation,
      );
    } catch (error) {
      if (!(error instanceof DomainError)) throw error;
      return response.withErrorPromise(error.code, error.message);
    }

    const refusal = await checkNewPassword(
      this.passwordPolicy,
      this.logger,
      registration.password,
      "Sign-up",
    );
    if (refusal) {
      return response.withErrorPromise(DomainErrorCodes.INVALID_INPUT, refusal);
    }

    const signedUp = await this.userRepository.signUp(
      new RequestModel(request.transactionId, registration),
    );
    if (signedUp.errorCode === DomainErrorCodes.DUPLICATE_ENTITY) {
      // Not awaited, so that a taken address does not answer later than a
      // free one
      void this.noticeExistingAccount(registration.email);
      return response;
    }
    return signedUp;
  }

  private async noticeExistingAccount(email: string): Promise<void> {
    const home = this.config.adminHomeUri;
    try {
      await this.mailService.sendExistingAccountMail(
        email,
        `${home}/#/login`,
        `${home}/#/forgot-password`,
      );
    } catch (error) {
      this.logger.err(
        `Error sending existing-account sign-up notice: ${safeErrorSummary(error)}`,
      );
    }
  }

  /**
   * Opens an account with its password. A wrong password, an unknown
   * address and a closed account get the same answer.
   */
  public async signIn(
    request: RequestModel<Credentials>,
  ): Promise<ResponseModel<User>> {
    const response = new ResponseModel<User>(request.transactionId);
    const data = request.data;
    if (!data) {
      return response.withErrorPromise(
        DomainErrorCodes.INVALID_INPUT,
        "Credentials are required.",
      );
    }
    if (!data.email || !data.password) {
      return response.withErrorPromise(
        DomainErrorCodes.INVALID_INPUT,
        "email and password are required.",
      );
    }

    try {
      const account = await this.accountPasswords.accountOpenedBy(
        { email: data.email },
        data.password,
      );
      if (!account) {
        return response.withError(
          DomainErrorCodes.INVALID_INPUT,
          "Incorrect username or password.",
        );
      }
      const rehashed = await this.accountPasswords.rehashIfOutdated(
        account,
        data.password,
      );
      response.data = await this.userRepository.recordSignIn(
        account.user,
        rehashed,
      );
    } catch (error) {
      this.logger.err(`Error in signIn: ${safeErrorSummary(error)}`);
      response.withError(
        DomainErrorCodes.SYSTEM_ERROR,
        "Internal server error",
      );
    }
    return response;
  }

  /**
   * Opens the account of a Google sign-in (EV-70 lot 5): found by its link
   * to the Google account, else by its address, else created; see
   * decideGoogleSignIn for when an address may be linked.
   */
  public async signInWithGoogle(
    request: RequestModel<GoogleProfile>,
  ): Promise<ResponseModel<User>> {
    const response = new ResponseModel<User>(request.transactionId);
    const profile = request.data;
    if (!profile?.sub || !profile.email) {
      return response.withError(
        DomainErrorCodes.INVALID_INPUT,
        "The Google account has no identifier or no address.",
      );
    }
    try {
      const { linked, byEmail, match } = await this.findGoogleMatch(profile);
      const decision = decideGoogleSignIn(profile, match);
      if (decision.action === "refuse") {
        return response.withError(
          DomainErrorCodes.UNAUTHORIZED_ACCESS,
          decision.reason,
        );
      }

      let account = linked ?? byEmail?.user ?? null;
      if (decision.action === "create") {
        const created = await this.userRepository.findOrCreateUser(
          new RequestModel(
            request.transactionId,
            User.builder()
              .setUser(profile.name)
              .setName(profile.name)
              .setEmail(profile.email)
              .build(),
          ),
        );
        if (created.errorCode || !created.data) return created;
        account = created.data;
      }
      if (!account?.id) {
        return response.withError(
          DomainErrorCodes.SYSTEM_ERROR,
          "Internal server error",
        );
      }

      const open = refuseClosedAccount(
        response.withResponse(account),
        DomainErrorCodes.FORBIDDEN,
      );
      if (open.errorCode) return open;
      if (decision.action !== "sign-in") {
        const dropped =
          decision.action === "link" && decision.dropPassword
            ? byEmail?.passwordHash
            : null;
        await this.linkGoogleAccount(account.id, profile.sub, dropped);
      }
      open.data = await this.userRepository.recordSignIn(account);
      return open;
    } catch (error) {
      this.logger.err(`Error in signInWithGoogle: ${safeErrorSummary(error)}`);
      return new ResponseModel<User>(request.transactionId).withError(
        DomainErrorCodes.SYSTEM_ERROR,
        "Internal server error",
      );
    }
  }

  /** The account of a Google sign-in: linked, else found by its address. */
  private async findGoogleMatch(profile: GoogleProfile): Promise<{
    linked: User | null;
    byEmail: PasswordAccount | null;
    match: GoogleAccountMatch;
  }> {
    const linked = await this.userRepository.findGoogleAccount(profile.sub);
    if (linked) return { linked, byEmail: null, match: { kind: "linked" } };
    const byEmail = await this.userRepository.findPasswordAccount({
      email: Email.clean(profile.email),
    });
    if (!byEmail) return { linked, byEmail, match: { kind: "none" } };
    return {
      linked,
      byEmail,
      match: {
        kind: "by-email",
        hasPassword: Boolean(byEmail.passwordHash),
        signedInSinceCreation: signedInSinceCreation(byEmail),
      },
    };
  }

  /**
   * Links the account to its Google account; with the hash of a password
   * nobody signed in with, removes that password (AUTH-07).
   */
  private async linkGoogleAccount(
    userId: string,
    googleSub: string,
    unusedPasswordHash: string | null | undefined,
  ): Promise<void> {
    if (!unusedPasswordHash) {
      await this.userRepository.linkGoogleIdentity(userId, googleSub);
      return;
    }
    await this.userRepository.linkGoogleIdentity(
      userId,
      googleSub,
      unusedPasswordHash,
    );
    this.logger.warn(
      `[GOOGLE LINK] Password of account ${userId} removed: never signed in to before its first Google sign-in (AUTH-07)`,
    );
  }

  /**
   * The guest of a session being renewed: its identifier comes from a signed
   * token, so no secret is asked. An identifier that has since become a
   * registered account gives a new guest.
   */
  public async getGuestData(
    request: RequestModel<string>,
  ): Promise<ResponseModel<User>> {
    const response = new ResponseModel<User>(request.transactionId);
    try {
      const requestedId = request.data;
      let guestId = requestedId || crypto.randomUUID();
      while (await this.isRegistered(guestId, request.transactionId)) {
        guestId = crypto.randomUUID();
      }
      if (requestedId && guestId === requestedId) {
        await this.guests.touch(guestId);
      }
      response.data = await this.guestUser(guestId, request.transactionId);
    } catch (error) {
      if (!(error instanceof DomainError)) throw error;
      response.withError(error.code, error.message);
    }
    return response;
  }

  /**
   * Signs in as a guest (EV-146, SEC-14). The guest kept by the browser comes
   * back only with the secret handed to it; any other identifier, or a wrong
   * secret, gives a new guest with a new secret. The guest gets its secret
   * back with its account.
   */
  public async signInAsGuest(
    request: RequestModel<GuestSignIn>,
  ): Promise<ResponseModel<{ user: User; guestSecret: string }>> {
    const { transactionId } = request;
    const response = new ResponseModel<{ user: User; guestSecret: string }>(
      transactionId,
    );
    try {
      const registered = (id: string) => this.isRegistered(id, transactionId);
      const guest =
        (await this.guests.returningGuest(request.data, registered)) ??
        (await this.guests.newGuest(registered));
      response.data = {
        user: await this.guestUser(guest.id, transactionId),
        guestSecret: guest.secret,
      };
    } catch (error) {
      if (!(error instanceof DomainError)) throw error;
      response.withError(error.code, error.message);
    }
    return response;
  }

  private async isRegistered(
    id: string,
    transactionId: string | undefined,
  ): Promise<boolean> {
    const exists = await this.userRepository.userExists(
      new RequestModel<string>(transactionId, id),
    );
    if (exists.errorCode) {
      throw new DomainError(exists.errorCode, exists.message ?? "");
    }
    return exists.data === true;
  }

  /** The guest account: the guest role and its permissions. */
  private async guestUser(
    id: string,
    transactionId: string | undefined,
  ): Promise<User> {
    const role = await this.roleRepository.queryGuestRole(
      new RequestModel<void>(transactionId),
    );
    const roles = role.data ? [role.data.name] : [];
    const permissions = role.data?.permissions
      ? role.data.permissions.map((permission) => permission.name)
      : [];

    return User.builder()
      .setId(id)
      .setName("Guest")
      .setUser("Guest")
      .setEmail("guest@variamos.com")
      .setRoles(roles)
      .setPermissions(permissions)
      .build();
  }
}
