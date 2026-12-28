import { ForeignKeyConstraintError } from "sequelize";
import logger from "#src/common/logger.js";
import type { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import { Visit } from "#src/Domain/Visit/Entity/Visit.js";
import type { IVisitRepository } from "#src/Domain/Visit/Repository/IVisitRepository.js";
import { BaseRepository } from "../BaseRepository.js";
import { logRepositoryError } from "../logRepositoryError.js";
import { VisitModel } from "./Visit.js";

export class VisitRepositoryImpl
  extends BaseRepository
  implements IVisitRepository
{
  public async registerVisit(
    request: RequestModel<Visit>,
  ): Promise<ResponseModel<Visit>> {
    const response = new ResponseModel<Visit>(request.transactionId);

    try {
      const { data } = request;

      if (!data) {
        response.withError(
          DomainErrorCodes.INVALID_INPUT,
          "Visit data is required",
        );
        return response;
      }

      const newVisit = await this.recordVisit(
        data.pageId,
        data.userId,
        data.countryCode || undefined,
      );

      response.data = new Visit(newVisit.pageId, newVisit.userId);
    } catch (error) {
      logRepositoryError("Error in registerVisit", error);
      response.withError(
        DomainErrorCodes.SYSTEM_ERROR,
        "Internal server error",
      );
    }

    return response;
  }

  /**
   * A country the countries table lacks (a code of the geolocation service,
   * a former code of an account) breaks the foreign key of page_visit: the
   * visit is still recorded, without a country (MET-23).
   */
  private async recordVisit(
    pageId: string,
    userId: string,
    countryCode: string | undefined,
  ): Promise<VisitModel> {
    try {
      return await VisitModel.create({ pageId, userId, countryCode });
    } catch (error) {
      if (!(countryCode && error instanceof ForeignKeyConstraintError)) {
        throw error;
      }
      logger.warn(
        `[visits] country ${JSON.stringify(countryCode)} is not in the countries table: visit kept without it`,
      );
      return await VisitModel.create({ pageId, userId });
    }
  }
}
