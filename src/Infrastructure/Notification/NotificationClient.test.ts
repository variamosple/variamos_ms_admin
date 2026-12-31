import axios, { AxiosError, type AxiosResponse } from "axios";
import { runWithRequestId } from "#src/common/requestContext.js";
import { NotificationRefusedError } from "#src/Domain/Notification/INotificationDispatcher.js";
import { NotificationClient } from "./NotificationClient.js";

vi.mock("#src/common/logger.js");

// The client posts where its settings say, with their token (EV-05)
describe("NotificationClient", () => {
  const client = new NotificationClient({
    serviceUrl: "http://notifications.test",
    internalToken: "internal-token",
  });
  const payload = {
    eventId: "e1",
    type: "info",
    title: "Title",
    message: "Message",
    recipients: { userIds: ["u1"] },
  } as never;

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("posts the notification to the service with the internal token", async () => {
    const post = vi.spyOn(axios, "post").mockResolvedValue({ data: {} });

    await client.dispatchNotification(payload);

    expect(post).toHaveBeenCalledWith(
      "http://notifications.test/notifications",
      payload,
      {
        headers: {
          "Content-Type": "application/json",
          "x-internal-token": "internal-token",
        },
        timeout: 5000,
      },
    );
  });

  it("propagates x-request-id when called inside a request context", async () => {
    const post = vi.spyOn(axios, "post").mockResolvedValue({ data: {} });
    const requestId = "0f1e2d3c4b5a69788796a5b4c3d2e1f0";

    await runWithRequestId(requestId, () =>
      client.dispatchNotification(payload),
    );

    expect(post).toHaveBeenCalledWith(
      "http://notifications.test/notifications",
      payload,
      {
        headers: {
          "Content-Type": "application/json",
          "x-internal-token": "internal-token",
          "x-request-id": requestId,
        },
        timeout: 5000,
      },
    );
  });

  it("fails when the service does not take it", async () => {
    vi.spyOn(axios, "post").mockRejectedValue(new Error("refused"));

    await expect(client.dispatchNotification(payload)).rejects.toThrow(
      "Failed to dispatch notification to the notification service.",
    );
  });

  const answered = (status: number) =>
    new AxiosError("Request failed", "ERR_BAD_REQUEST", undefined, undefined, {
      status,
    } as AxiosResponse);

  it.each([400, 413])(
    "tells a refusal of the service (%i) from a failure (NOT-04)",
    async (status) => {
      vi.spyOn(axios, "post").mockRejectedValue(answered(status));

      await expect(client.dispatchNotification(payload)).rejects.toBeInstanceOf(
        NotificationRefusedError,
      );
    },
  );

  it("keeps a failure of the service a failure", async () => {
    vi.spyOn(axios, "post").mockRejectedValue(answered(503));

    const failure = client.dispatchNotification(payload);
    await expect(failure).rejects.toThrow(
      "Failed to dispatch notification to the notification service.",
    );
    await expect(failure).rejects.not.toBeInstanceOf(NotificationRefusedError);
  });
});
