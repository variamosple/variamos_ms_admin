import { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import type { ICountriesRepository } from "#src/Domain/Countries/Repository/ICountriesRepository.js";
import type { Visit } from "#src/Domain/Visit/Entity/Visit.js";
import type { IVisitRepository } from "#src/Domain/Visit/Repository/IVisitRepository.js";

export class VisitUseCase {
  public constructor(
    private readonly visitRepository: IVisitRepository,
    private readonly countriesRepository: ICountriesRepository,
  ) {}

  public async registerVisit(
    request: RequestModel<Visit>,
    ipAddress?: string,
  ): Promise<ResponseModel<Visit>> {
    if (!request.data) {
      return new ResponseModel<Visit>(request.transactionId).withError(
        DomainErrorCodes.INVALID_INPUT,
        "Visit data is required.",
      );
    }

    request.data.countryCode = await this.countryOf(
      request.transactionId,
      request.data.userId,
      ipAddress,
    );

    return this.visitRepository.registerVisit(request);
  }

  /**
   * The country of a visit: the account's, else the address's, else none.
   * The country only feeds the map of the dashboard: when it cannot be read,
   * the visit is still recorded, without a country (MET-23). The
   * repository has logged the failure.
   */
  private async countryOf(
    transactionId: string | undefined,
    userId: string,
    ipAddress: string | undefined,
  ): Promise<string | null> {
    try {
      const account = await this.countriesRepository.getUserCountryCode(
        new RequestModel(transactionId, userId),
      );
      if (account.errorCode) return null;
      if (account.data) return account.data;
      if (!ipAddress) return null;
      const address = await this.countriesRepository.getIpCountryCode(
        new RequestModel(transactionId, ipAddress),
      );
      return address.data || null;
    } catch {
      return null;
    }
  }
}
