import type { IActivityJournal } from "#src/Domain/Activity/IActivityJournal.js";
import { withJournal } from "#src/Domain/Activity/withJournal.js";
import type { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import type { TransactionScope } from "#src/Domain/Core/Entity/TransactionScope.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import type { ILogger } from "#src/Domain/Core/Service/ILogger.js";
import type { TrustedDeviceUseCase } from "#src/Domain/Mfa/UseCase/TrustedDeviceUseCase.js";
import { epochSecondsOf } from "#src/Domain/Session/SessionLimits.js";
import {
  type PasswordUpdate,
  SAME_PASSWORD,
} from "#src/Domain/User/Entity/PasswordUpdate.js";
import type { PersonalInformationUpdate } from "#src/Domain/User/Entity/PersonalInformationUpdate.js";
import {
  checkNewPassword,
  DEFAULT_PASSWORD_POLICY_PROVIDER,
  type IPasswordPolicyProvider,
} from "#src/Domain/User/Service/PasswordPolicyService.js";
import type { UserRepositories } from "#src/Domain/User/UserRepositories.js";

export interface UserManagementRevocationHooks {
  trustedDevices?: Pick<TrustedDeviceUseCase, "forgetAll">;
  revokePendingMfa?: (userId: string) => void;
}

export class UserManagementUseCase {
  public constructor(
    private readonly repositories: Pick<
      UserRepositories,
      "accounts" | "passwords" | "sessions"
    > &
      UserManagementRevocationHooks,
    private readonly journal: IActivityJournal,
    private readonly logger: ILogger,
    private readonly passwordPolicy: IPasswordPolicyProvider = DEFAULT_PASSWORD_POLICY_PROVIDER,
  ) {}

  public async enable(
    request: RequestModel<string>,
  ): Promise<ResponseModel<void>> {
    return await withJournal(
      this.journal,
      this.userActivity(request, "user.enable", { isEnabled: true }),
      () => this.repositories.accounts.enableUser(request),
    );
  }

  public async disable(
    request: RequestModel<string>,
  ): Promise<ResponseModel<void>> {
    return await withJournal(
      this.journal,
      this.userActivity(request, "user.disable", { isEnabled: false }),
      () =>
        this.endingSessions(request, () =>
          this.repositories.accounts.disableUser(request),
        ),
    );
  }

  public async delete(
    request: RequestModel<string>,
  ): Promise<ResponseModel<void>> {
    return await withJournal(
      this.journal,
      this.userActivity(request, "user.delete", { isDeleted: true }),
      () =>
        this.endingSessions(request, () =>
          this.repositories.accounts.deleteUser(request),
        ),
    );
  }

  /**
   * "Sign out everywhere" (EV-163): ends every session of the signed-in
   * account, the one asking included.
   */
  public async signOutEverywhere(
    request: RequestModel<string>,
  ): Promise<ResponseModel<void>> {
    return await withJournal(
      this.journal,
      this.userActivity(request, "user.sessions.end", { sessionsEnded: true }),
      () =>
        this.endingSessions(request, () =>
          Promise.resolve(new ResponseModel<void>(request.transactionId)),
        ),
    );
  }

  /**
   * Cuts the sessions of the account, then runs the action (EV-163,
   * ADR-0139). The cut comes first: if it fails, the action is not done,
   * rather than done with the sessions still open. A cut left by a refused
   * action only asks the account to sign in again.
   */
  private async endingSessions(
    request: RequestModel<string>,
    action: () => Promise<ResponseModel<void>>,
    scope?: TransactionScope,
  ): Promise<ResponseModel<void>> {
    if (request.data) {
      const atSeconds = epochSecondsOf(Date.now());
      await (scope
        ? this.repositories.sessions.cutAll(request.data, atSeconds, scope)
        : this.repositories.sessions.cutAll(request.data, atSeconds));
      await (scope
        ? this.repositories.trustedDevices?.forgetAll(request.data, scope)
        : this.repositories.trustedDevices?.forgetAll(request.data));
      this.repositories.revokePendingMfa?.(request.data);
    }
    return await action();
  }

  private userActivity(
    request: RequestModel<string>,
    action: string,
    after: Record<string, boolean>,
  ) {
    return {
      actorId: request.actorId,
      action,
      entityType: "user",
      entityId: request.data,
      after,
      transactionId: request.transactionId,
    };
  }

  public async updateProfile(
    request: RequestModel<PersonalInformationUpdate>,
  ): Promise<ResponseModel<void>> {
    return await this.repositories.accounts.updatePersonalInformation(request);
  }

  public async updatePassword(
    request: RequestModel<PasswordUpdate>,
  ): Promise<ResponseModel<void>> {
    const response = new ResponseModel<void>(request.transactionId);

    const data = request.data;
    if (!data) {
      return response.withErrorPromise(
        DomainErrorCodes.INVALID_INPUT,
        "Password update data is required.",
      );
    }
    const currentPassword = data.getCurrentPassword();
    const newPassword = data.getNewPassword();
    const passwordConfirmation = data.getPasswordConfirmation();

    if (!currentPassword || !newPassword || !passwordConfirmation) {
      return response.withErrorPromise(
        DomainErrorCodes.INVALID_INPUT,
        "Current password, new password and password confirmation are required.",
      );
    }

    if (newPassword !== passwordConfirmation) {
      return response.withErrorPromise(
        DomainErrorCodes.INVALID_INPUT,
        "New password and password confirmation do not match.",
      );
    }

    // As a reset refuses it: a change must change the password (AUTH-09)
    if (newPassword === currentPassword) {
      return response.withErrorPromise(
        DomainErrorCodes.INVALID_INPUT,
        SAME_PASSWORD,
      );
    }

    const refusal = await checkNewPassword(
      this.passwordPolicy,
      this.logger,
      newPassword,
      "Password change",
    );
    if (refusal) {
      return response.withErrorPromise(DomainErrorCodes.INVALID_INPUT, refusal);
    }

    const result =
      await this.repositories.passwords.updateUserPassword(request);
    if (!result.errorCode) {
      this.repositories.revokePendingMfa?.(data.getId());
    }
    return result;
  }
}
