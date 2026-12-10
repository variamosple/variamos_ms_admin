import type { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import { refuseClosedAccount } from "#src/Domain/User/Entity/AccountAccess.js";
import type { MyAccount } from "#src/Domain/User/Entity/MyAccount.js";
import type { User } from "#src/Domain/User/Entity/User.js";
import type { UserFilter } from "#src/Domain/User/Entity/UserFilter.js";
import type { UserListItem } from "#src/Domain/User/Entity/UserListItem.js";
import type { IUserRepository } from "#src/Domain/User/IUserRepository.js";

export class UserQueryUseCase {
  public constructor(private readonly userRepository: IUserRepository) {}

  public async queryList(
    request: RequestModel<UserFilter>,
  ): Promise<ResponseModel<UserListItem[]>> {
    return await this.userRepository.queryUsers(request);
  }

  public async queryById(
    request: RequestModel<string>,
  ): Promise<ResponseModel<User>> {
    return await this.userRepository.queryById(request);
  }

  /** The user of a session, refused once its account is closed. */
  public async sessionUser(
    request: RequestModel<string>,
  ): Promise<ResponseModel<User>> {
    return refuseClosedAccount(
      await this.userRepository.findSessionUser(request),
      DomainErrorCodes.INVALID_INPUT,
    );
  }

  /**
   * The account of the signed-in user, without its roles and permissions,
   * and whether it has a password: "My account" offers to change it only
   * then (EV-162 lot 3).
   */
  public async myAccount(
    request: RequestModel<string>,
  ): Promise<ResponseModel<MyAccount>> {
    const response = await this.userRepository.queryById(request);
    const account = new ResponseModel<MyAccount>(request.transactionId, {
      errorCode: response.errorCode,
      message: response.message,
    });
    const user = response.data;
    if (!user) {
      return account.withResponse(user);
    }
    return account.withResponse({
      id: user.id,
      user: user.user,
      name: user.name,
      email: user.email,
      countryCode: user.countryCode,
      countryName: user.countryName,
      isEnabled: user.isEnabled,
      isDeleted: user.isDeleted,
      createdAt: user.createdAt,
      lastLogin: user.lastLogin,
      hasPassword: user.id
        ? await this.userRepository.hasPassword(user.id)
        : false,
    });
  }
}
