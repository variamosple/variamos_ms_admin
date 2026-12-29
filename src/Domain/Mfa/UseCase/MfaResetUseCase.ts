import type { IActivityJournal } from "#src/Domain/Activity/IActivityJournal.js";
import { withJournal } from "#src/Domain/Activity/withJournal.js";
import { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import { errorMessage } from "#src/Domain/Core/Error/errorMessage.js";
import type { ILogger } from "#src/Domain/Core/Service/ILogger.js";
import type { IMailService } from "#src/Domain/Mail/IMailService.js";
import type { IUserMfaRepository } from "#src/Domain/Mfa/Repository/IUserMfaRepository.js";
import type { ISessionCutoffRepository } from "#src/Domain/Session/ISessionCutoffRepository.js";
import { epochSecondsOf } from "#src/Domain/Session/SessionLimits.js";
import type { IUserRepository } from "#src/Domain/User/IUserRepository.js";

export interface AccountMfaStatus {
  enabled: boolean;
}

export interface MfaResetResult {
  /** False when the owner could not be told by e-mail. */
  emailSent: boolean;
}

/** What the reset of a second factor reads and records. */
export interface MfaResetUseCaseDependencies {
  mfaRepository: Pick<IUserMfaRepository, "findByUser" | "remove">;
  userRepository: Pick<IUserRepository, "queryById">;
  mailService: Pick<IMailService, "sendMfaResetMail">;
  /** Ends the sessions of the account before its factor is removed (EV-163). */
  sessions: Pick<ISessionCutoffRepository, "cutAll">;
  revokePendingMfa?: (userId: string) => void;
  journal: IActivityJournal;
  logger: ILogger;
}

/**
 * An administrator turns off the second factor of an account that lost it,
 * phone and recovery codes included (SPC-2026-10-17-001, lot 4). The role
 * hierarchy is checked by the route; the owner is told by e-mail.
 */
export class MfaResetUseCase {
  private readonly mfaRepository: Pick<
    IUserMfaRepository,
    "findByUser" | "remove"
  >;
  private readonly userRepository: Pick<IUserRepository, "queryById">;
  private readonly mailService: Pick<IMailService, "sendMfaResetMail">;
  private readonly sessions: Pick<ISessionCutoffRepository, "cutAll">;
  private readonly revokePendingMfa?: (userId: string) => void;
  private readonly journal: IActivityJournal;
  private readonly logger: ILogger;

  public constructor(dependencies: MfaResetUseCaseDependencies) {
    const {
      mfaRepository,
      userRepository,
      mailService,
      sessions,
      revokePendingMfa,
      journal,
      logger,
    } = dependencies;
    this.mfaRepository = mfaRepository;
    this.userRepository = userRepository;
    this.mailService = mailService;
    this.sessions = sessions;
    this.revokePendingMfa = revokePendingMfa;
    this.journal = journal;
    this.logger = logger;
  }

  public async status(
    transactionId: string,
    userId: string,
  ): Promise<ResponseModel<AccountMfaStatus>> {
    const response = new ResponseModel<AccountMfaStatus>(transactionId);
    try {
      const record = await this.mfaRepository.findByUser(userId);
      return response.withResponse({ enabled: Boolean(record?.enabledAt) });
    } catch (error) {
      return this.systemError(response, "status", error);
    }
  }

  public async reset(
    transactionId: string,
    userId: string,
    adminId: string,
  ): Promise<ResponseModel<MfaResetResult>> {
    return await withJournal(
      this.journal,
      {
        actorId: adminId,
        action: "user.mfa.reset",
        entityType: "user",
        entityId: userId,
        after: { mfaEnabled: false },
        transactionId,
      },
      () => this.turnOff(transactionId, userId, adminId),
    );
  }

  private async turnOff(
    transactionId: string,
    userId: string,
    adminId: string,
  ): Promise<ResponseModel<MfaResetResult>> {
    const response = new ResponseModel<MfaResetResult>(transactionId);
    try {
      const record = await this.mfaRepository.findByUser(userId);
      if (!record?.enabledAt) {
        return response.withError(
          DomainErrorCodes.ENTITY_NOT_FOUND,
          "Two-factor authentication is not on for this account.",
        );
      }
      const user = await this.userRepository.queryById(
        new RequestModel(transactionId, userId),
      );
      if (user.errorCode || !user.data) {
        return response.withError(
          DomainErrorCodes.ENTITY_NOT_FOUND,
          "User not found.",
        );
      }

      // Whoever holds the lost factor's sessions signs in again: first, so
      // that the factor is never removed with them still open (ADR-0139)
      await this.sessions.cutAll(userId, epochSecondsOf(Date.now()));
      this.revokePendingMfa?.(userId);
      await this.mfaRepository.remove(userId);
      this.logger.info(
        `[MFA] Two-factor authentication of user ${userId} turned off by administrator ${adminId}`,
      );

      const emailSent = await this.mailService
        .sendMfaResetMail(user.data.email)
        .catch(() => false);
      if (!emailSent) {
        this.logger.warn(`[MFA] User ${userId} could not be told of the reset`);
      }
      return response.withResponse({ emailSent });
    } catch (error) {
      return this.systemError(response, "reset", error);
    }
  }

  private systemError<T>(
    response: ResponseModel<T>,
    operation: string,
    error: unknown,
  ): ResponseModel<T> {
    this.logger.err(`[MFA] ${operation} failed: ${errorMessage(error)}`);
    return response.withError(
      DomainErrorCodes.SYSTEM_ERROR,
      "Internal server error",
    );
  }
}
