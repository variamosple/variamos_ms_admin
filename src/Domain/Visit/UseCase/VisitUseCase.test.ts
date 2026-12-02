import { type MockProxy, mock } from "vitest-mock-extended";
import { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import type { ICountriesRepository } from "#src/Domain/Countries/Repository/ICountriesRepository.js";
import { Visit } from "#src/Domain/Visit/Entity/Visit.js";
import type { IVisitRepository } from "#src/Domain/Visit/Repository/IVisitRepository.js";
import { VisitUseCase } from "./VisitUseCase.js";

describe("VisitUseCase - Unit Tests", () => {
  let useCase: VisitUseCase;
  let mockVisitRepository: MockProxy<IVisitRepository>;
  let mockCountriesRepository: MockProxy<ICountriesRepository>;

  beforeEach(() => {
    mockVisitRepository = mock<IVisitRepository>();
    mockCountriesRepository = mock<ICountriesRepository>();
    useCase = new VisitUseCase(mockVisitRepository, mockCountriesRepository);
  });

  test("should return error if visit data is missing", async () => {
    const req = new RequestModel<Visit>("tx-1", undefined);
    const res = await useCase.registerVisit(req);

    expect(res.errorCode).toBe(DomainErrorCodes.INVALID_INPUT);
    expect(res.message).toBe("Visit data is required.");
    expect(mockVisitRepository.registerVisit).not.toHaveBeenCalled();
  });

  test("records the visit without a country when the account's cannot be read (MET-23)", async () => {
    mockCountriesRepository.getUserCountryCode.mockResolvedValue(
      new ResponseModel<string>("tx-1").withError(
        DomainErrorCodes.SYSTEM_ERROR,
        "Database not responding",
      ),
    );
    mockVisitRepository.registerVisit.mockImplementation(async (request) =>
      new ResponseModel<Visit>("tx-1").withResponse(request.data as Visit),
    );

    const res = await useCase.registerVisit(
      new RequestModel<Visit>("tx-1", new Visit("home", "user-123")),
      "203.0.113.7",
    );

    expect(res.errorCode).toBeUndefined();
    expect(res.data?.countryCode).toBeNull();
    // The failure is not passed on to a lookup by address
    expect(mockCountriesRepository.getIpCountryCode).not.toHaveBeenCalled();
  });

  test.each([
    ["the account lookup", "getUserCountryCode"],
    ["the address lookup", "getIpCountryCode"],
  ] as const)(
    "records the visit without a country when %s throws (MET-23)",
    async (_name, lookup) => {
      mockCountriesRepository.getUserCountryCode.mockResolvedValue(
        new ResponseModel<string>("tx-1"),
      );
      mockCountriesRepository[lookup].mockRejectedValue(new Error("down"));
      mockVisitRepository.registerVisit.mockImplementation(async (request) =>
        new ResponseModel<Visit>("tx-1").withResponse(request.data as Visit),
      );

      const res = await useCase.registerVisit(
        new RequestModel<Visit>("tx-1", new Visit("home", "user-123")),
        "203.0.113.7",
      );

      expect(res.data?.countryCode).toBeNull();
      expect(mockVisitRepository.registerVisit).toHaveBeenCalledTimes(1);
    },
  );

  test("should register visit successfully using user country code", async () => {
    const visit = new Visit("home", "user-123");
    const mockCountryResponse = new ResponseModel<string>("tx-1").withResponse(
      "FR",
    );
    mockCountriesRepository.getUserCountryCode.mockResolvedValue(
      mockCountryResponse,
    );

    const mockSavedVisit = new Visit("home", "user-123", "FR");
    const mockRegisterResponse = new ResponseModel<Visit>("tx-1").withResponse(
      mockSavedVisit,
    );
    mockVisitRepository.registerVisit.mockResolvedValue(mockRegisterResponse);

    const req = new RequestModel<Visit>("tx-1", visit);
    const res = await useCase.registerVisit(req);

    expect(res.data).toBe(mockSavedVisit);
    expect(mockCountriesRepository.getUserCountryCode).toHaveBeenCalledWith(
      expect.objectContaining({ data: "user-123" }),
    );
    expect(mockVisitRepository.registerVisit).toHaveBeenCalledWith(req);
    expect(visit.countryCode).toBe("FR");
  });

  test("should fallback to IP country code when user country code is null and ipAddress is provided", async () => {
    const visit = new Visit("home", "user-123");
    const mockUserCountryResponse = new ResponseModel<string>(
      "tx-1",
    ).withResponse(null);
    mockCountriesRepository.getUserCountryCode.mockResolvedValue(
      mockUserCountryResponse,
    );

    const mockIpCountryResponse = new ResponseModel<string>(
      "tx-1",
    ).withResponse("US");
    mockCountriesRepository.getIpCountryCode.mockResolvedValue(
      mockIpCountryResponse,
    );

    const mockSavedVisit = new Visit("home", "user-123", "US");
    const mockRegisterResponse = new ResponseModel<Visit>("tx-1").withResponse(
      mockSavedVisit,
    );
    mockVisitRepository.registerVisit.mockResolvedValue(mockRegisterResponse);

    const req = new RequestModel<Visit>("tx-1", visit);
    const res = await useCase.registerVisit(req, "192.168.1.1");

    expect(res.data).toBe(mockSavedVisit);
    expect(mockCountriesRepository.getIpCountryCode).toHaveBeenCalledWith(
      expect.objectContaining({ data: "192.168.1.1" }),
    );
    expect(visit.countryCode).toBe("US");
  });

  test("should fallback to null countryCode if ipCountryResponse has no data", async () => {
    const visit = new Visit("home", "user-123");
    const mockUserCountryResponse = new ResponseModel<string>(
      "tx-1",
    ).withResponse(null);
    mockCountriesRepository.getUserCountryCode.mockResolvedValue(
      mockUserCountryResponse,
    );

    const mockIpCountryResponse = new ResponseModel<string>(
      "tx-1",
    ).withResponse(null);
    mockCountriesRepository.getIpCountryCode.mockResolvedValue(
      mockIpCountryResponse,
    );

    const mockSavedVisit = new Visit("home", "user-123", null);
    const mockRegisterResponse = new ResponseModel<Visit>("tx-1").withResponse(
      mockSavedVisit,
    );
    mockVisitRepository.registerVisit.mockResolvedValue(mockRegisterResponse);

    const req = new RequestModel<Visit>("tx-1", visit);
    const res = await useCase.registerVisit(req, "192.168.1.1");

    expect(res.data).toBe(mockSavedVisit);
    expect(visit.countryCode).toBeNull();
  });

  test("should not query IP country code if ipAddress is not provided", async () => {
    const visit = new Visit("home", "user-123");
    const mockUserCountryResponse = new ResponseModel<string>(
      "tx-1",
    ).withResponse(null);
    mockCountriesRepository.getUserCountryCode.mockResolvedValue(
      mockUserCountryResponse,
    );

    const mockSavedVisit = new Visit("home", "user-123", null);
    const mockRegisterResponse = new ResponseModel<Visit>("tx-1").withResponse(
      mockSavedVisit,
    );
    mockVisitRepository.registerVisit.mockResolvedValue(mockRegisterResponse);

    const req = new RequestModel<Visit>("tx-1", visit);
    const res = await useCase.registerVisit(req, undefined);

    expect(res.data).toBe(mockSavedVisit);
    expect(mockCountriesRepository.getIpCountryCode).not.toHaveBeenCalled();
  });

  test("should fallback to null countryCode if ipCountryResponse is null", async () => {
    const visit = new Visit("home", "user-123");
    const mockUserCountryResponse = new ResponseModel<string>(
      "tx-1",
    ).withResponse(null);
    mockCountriesRepository.getUserCountryCode.mockResolvedValue(
      mockUserCountryResponse,
    );

    const getNullResponse = (): ResponseModel<string> | null => null;
    mockCountriesRepository.getIpCountryCode.mockResolvedValue(
      getNullResponse() as ResponseModel<string>,
    );

    const mockSavedVisit = new Visit("home", "user-123", null);
    const mockRegisterResponse = new ResponseModel<Visit>("tx-1").withResponse(
      mockSavedVisit,
    );
    mockVisitRepository.registerVisit.mockResolvedValue(mockRegisterResponse);

    const req = new RequestModel<Visit>("tx-1", visit);
    const res = await useCase.registerVisit(req, "192.168.1.1");

    expect(res.data).toBe(mockSavedVisit);
    expect(visit.countryCode).toBeNull();
  });
});
