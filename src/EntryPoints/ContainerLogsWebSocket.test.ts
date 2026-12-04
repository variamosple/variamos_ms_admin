import { createServer, type Server } from "node:http";
import { type AddressInfo, connect } from "node:net";
import { PassThrough } from "node:stream";
import { WebSocket } from "ws";
import logger from "#src/common/logger.js";
import { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import {
  attachContainerLogsWebSocket,
  type ContainerLogsDependencies,
  MAX_LOGS_MESSAGE_BYTES,
  upgradeRefusal,
} from "./ContainerLogsWebSocket.js";

const ALLOWED = (origin: string): boolean =>
  origin === "https://app.variamos.com";

describe("upgradeRefusal", () => {
  const request = {
    url: "/",
    origin: "https://app.variamos.com",
    cookie: "authToken=session-token",
  };

  it.each([["/"], ["/ws"], ["/ws?retry=1"]])(
    "accepts the logs path %s",
    (url) => {
      expect(upgradeRefusal({ ...request, url }, ALLOWED, 0)).toBeNull();
    },
  );

  it.each([["/x"], ["/v1/users"], ["/ws/"], [undefined]])(
    "refuses another path (%s) with 404",
    (url) => {
      expect(upgradeRefusal({ ...request, url }, ALLOWED, 0)?.status).toBe(404);
    },
  );

  it("refuses a request without Origin, or with an unlisted one, with 403", () => {
    expect(
      upgradeRefusal({ ...request, origin: undefined }, ALLOWED, 0)?.status,
    ).toBe(403);
    expect(
      upgradeRefusal(
        { ...request, origin: "https://evil.example.com" },
        ALLOWED,
        0,
      )?.status,
    ).toBe(403);
  });

  it("refuses a request without session cookie with 401", () => {
    expect(
      upgradeRefusal({ ...request, cookie: undefined }, ALLOWED, 0)?.status,
    ).toBe(401);
    expect(
      upgradeRefusal({ ...request, cookie: "other=1" }, ALLOWED, 0)?.status,
    ).toBe(401);
  });

  it("refuses a socket beyond the limit with 503", () => {
    expect(upgradeRefusal(request, ALLOWED, 19)).toBeNull();
    expect(upgradeRefusal(request, ALLOWED, 20)?.status).toBe(503);
    expect(upgradeRefusal(request, ALLOWED, 2, 2)?.status).toBe(503);
  });
});

describe("container logs WebSocket", () => {
  let server: Server;
  let sockets: ReturnType<typeof attachContainerLogsWebSocket>;
  let port: number;
  let url: string;
  let deps: ContainerLogsDependencies & {
    checkAccess: ReturnType<typeof vi.fn>;
    watchLogs: ReturnType<typeof vi.fn>;
  };
  const streams: PassThrough[] = [];

  const start = async (overrides: Partial<ContainerLogsDependencies> = {}) => {
    deps = {
      isAllowedOrigin: ALLOWED,
      checkAccess: vi.fn().mockResolvedValue({ data: {} }),
      watchLogs: vi.fn().mockImplementation(async () => {
        const stream = new PassThrough();
        streams.push(stream);
        return new ResponseModel<NodeJS.ReadableStream>("tx").withResponse(
          stream,
        );
      }),
      ...overrides,
    } as typeof deps;
    server = createServer();
    sockets = attachContainerLogsWebSocket(server, deps);
    await new Promise<void>((resolve) => {
      server.listen(0, resolve);
    });
    port = (server.address() as AddressInfo).port;
    url = `ws://127.0.0.1:${port}`;
  };

  const open = (
    origin: string | null = "https://app.variamos.com",
    { path = "/", cookie = "authToken=session-token", autoPong = true } = {},
  ) =>
    new WebSocket(`${url}${path}`, {
      headers: cookie ? { Cookie: cookie } : {},
      autoPong,
      ...(origin ? { origin } : {}),
    });

  const refused = (ws: WebSocket) =>
    new Promise<string>((resolve) => {
      ws.on("error", (error) => resolve(error.message));
    });

  const opened = (ws: WebSocket) =>
    new Promise<void>((resolve) => {
      ws.on("open", () => resolve());
    });

  const closed = (ws: WebSocket) =>
    new Promise<{ code: number; reason: string }>((resolve) => {
      ws.on("close", (code, reason) =>
        resolve({ code, reason: reason.toString() }),
      );
    });

  const nextMessage = (ws: WebSocket) =>
    new Promise<unknown>((resolve) => {
      ws.once("message", (data) => resolve(JSON.parse(data.toString())));
    });

  // The messages received until the socket closes, and how it closed
  const messagesUntilClosed = (ws: WebSocket) => {
    const messages: unknown[] = [];
    ws.on("message", (data) => {
      messages.push(JSON.parse(data.toString()));
    });
    return closed(ws).then((close) => ({ messages, ...close }));
  };

  beforeEach(() => {
    vi.spyOn(logger, "err").mockImplementation(() => {});
    vi.spyOn(logger, "warn").mockImplementation(() => {});
    streams.length = 0;
  });

  afterEach(async () => {
    // A test that failed before closing its socket must not hold the server
    for (const client of sockets.clients) client.terminate();
    sockets.close();
    await new Promise((resolve) => {
      server.close(resolve);
    });
    vi.restoreAllMocks();
  });

  it.each([
    ["another path", () => open(null, { path: "/x" }), "404"],
    ["no Origin", () => open(null), "403"],
    [
      "an origin that is not listed",
      () => open("https://evil.example.com"),
      "403",
    ],
    [
      "no session cookie",
      () => open("https://app.variamos.com", { cookie: "" }),
      "401",
    ],
  ])("refuses the upgrade for %s", async (_label, client, status) => {
    await start();

    await expect(refused(client())).resolves.toContain(status);
    expect(deps.checkAccess).not.toHaveBeenCalled();
  });

  it("accepts the path of the development kit", async () => {
    await start();
    const ws = open("https://app.variamos.com", { path: "/ws" });

    await opened(ws);
    expect(ws.readyState).toBe(WebSocket.OPEN);
    ws.close();
  });

  it("refuses a socket beyond the limit, then accepts one when a place frees", async () => {
    await start({ maxSockets: 1 });
    const first = open();
    await opened(first);

    await expect(refused(open())).resolves.toContain("503");

    first.close();
    await closed(first);
    await vi.waitFor(async () => {
      const again = open();
      await opened(again);
      again.close();
    });
  });

  // AUTH-19: two bytes, opcode 3 (reserved), stopped the process
  it("closes the connection on an invalid frame and keeps serving", async () => {
    await start();
    const socket = connect(port, "127.0.0.1");
    const response = new Promise<string>((resolve) => {
      socket.once("data", (data) => resolve(data.toString()));
    });
    const socketClosed = new Promise<void>((resolve) => {
      socket.on("close", () => resolve());
    });
    socket.write(
      [
        "GET / HTTP/1.1",
        "Host: 127.0.0.1",
        "Upgrade: websocket",
        "Connection: Upgrade",
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
        "Sec-WebSocket-Version: 13",
        "Origin: https://app.variamos.com",
        "Cookie: authToken=session-token",
        "",
        "",
      ].join("\r\n"),
    );
    await expect(response).resolves.toMatch(/^HTTP\/1\.1 101 /);

    socket.write(Buffer.from([0x83, 0x00]));

    await socketClosed;
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("invalid opcode 3"),
    );
    expect(server.listening).toBe(true);
    const next = open();
    await opened(next);
    next.close();
  });

  it("closes the connection on a message over the size limit", async () => {
    await start();
    const ws = open();
    await opened(ws);

    ws.send("x".repeat(MAX_LOGS_MESSAGE_BYTES + 1));

    await expect(closed(ws)).resolves.toMatchObject({ code: 1009 });
    expect(deps.watchLogs).not.toHaveBeenCalled();
    expect(server.listening).toBe(true);
  });

  it("reports a failed log stream to the client and keeps serving", async () => {
    await start();
    const ws = open();
    ws.on("open", () => ws.send(JSON.stringify({ microserviceId: "svc" })));
    await vi.waitFor(() => expect(streams).toHaveLength(1));

    const received = nextMessage(ws);
    streams[0]?.destroy(new Error("Docker connection lost"));

    await expect(received).resolves.toEqual({
      type: "error",
      code: "stream-failed",
      message: "The log stream stopped.",
    });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("Docker connection lost"),
    );
    ws.close();
  });

  it("closes the socket of a session without the logs permission", async () => {
    await start({
      checkAccess: vi.fn().mockResolvedValue({ errorCode: 403 }),
    });
    const ws = open();
    ws.on("open", () => ws.send(JSON.stringify({ microserviceId: "svc" })));

    // FEA-10: the screen is told why, not only by the close reason
    await expect(messagesUntilClosed(ws)).resolves.toEqual({
      messages: [
        {
          type: "error",
          code: "access-denied",
          message: "Your account may not read the logs of the services.",
        },
      ],
      code: 1008,
      reason: "Access denied",
    });
    expect(deps.checkAccess).toHaveBeenCalledWith("session-token");
    expect(deps.watchLogs).not.toHaveBeenCalled();
  });

  it("streams the logs asked for right after opening", async () => {
    await start();
    const ws = open();
    ws.on("open", () =>
      ws.send(JSON.stringify({ microserviceId: "variamos_ms_languages" })),
    );
    await vi.waitFor(() => expect(streams).toHaveLength(1));

    const received = nextMessage(ws);
    streams[0]?.write("line 1\n");

    await expect(received).resolves.toEqual({
      type: "line",
      text: "line 1\n",
    });
    expect(deps.watchLogs).toHaveBeenCalledWith(
      expect.objectContaining({ data: "variamos_ms_languages" }),
    );
    ws.close();
  });

  it("follows one stream at a time: a new request closes the previous one", async () => {
    await start();
    const ws = open();
    await new Promise((resolve) => {
      ws.on("open", resolve);
    });

    ws.send(JSON.stringify({ microserviceId: "svc-a" }));
    await vi.waitFor(() => expect(streams).toHaveLength(1));
    ws.send(JSON.stringify({ microserviceId: "svc-b" }));
    await vi.waitFor(() => expect(streams).toHaveLength(2));

    expect(streams[0]?.destroyed).toBe(true);
    expect(streams[1]?.destroyed).toBe(false);
    ws.close();
  });

  // Docker answers later than the next message, or than the socket (MET-08)
  const slowDocker = () => {
    const answers: (() => void)[] = [];
    const watchLogs = vi.fn().mockImplementation(
      () =>
        new Promise((resolve) => {
          const stream = new PassThrough();
          streams.push(stream);
          answers.push(() =>
            resolve(
              new ResponseModel<NodeJS.ReadableStream>("tx").withResponse(
                stream,
              ),
            ),
          );
        }),
    );
    return { watchLogs, answers };
  };

  it("destroys a stream that arrives after another request (MET-08)", async () => {
    const { watchLogs, answers } = slowDocker();
    await start({ watchLogs });
    const ws = open();
    await opened(ws);

    ws.send(JSON.stringify({ microserviceId: "svc-a" }));
    ws.send(JSON.stringify({ microserviceId: "svc-b" }));
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    answers[1]?.();
    answers[0]?.();

    await vi.waitFor(() => expect(streams[0]?.destroyed).toBe(true));
    expect(streams[1]?.destroyed).toBe(false);
    ws.close();
    await vi.waitFor(() => expect(streams[1]?.destroyed).toBe(true));
  });

  it("destroys a stream that arrives after the socket closed (MET-08)", async () => {
    const { watchLogs, answers } = slowDocker();
    await start({ watchLogs });
    const ws = open();
    await opened(ws);
    ws.send(JSON.stringify({ microserviceId: "svc" }));
    await vi.waitFor(() => expect(answers).toHaveLength(1));

    ws.close();
    await closed(ws);
    answers[0]?.();

    await vi.waitFor(() => expect(streams[0]?.destroyed).toBe(true));
  });

  it("closes the stream when the socket closes", async () => {
    await start();
    const ws = open();
    ws.on("open", () => ws.send(JSON.stringify({ microserviceId: "svc" })));
    await vi.waitFor(() => expect(streams).toHaveLength(1));

    ws.close();

    await vi.waitFor(() => expect(streams[0]?.destroyed).toBe(true));
  });

  it.each([
    ["not JSON", "hello"],
    ["no id", JSON.stringify({})],
    ["a too long id", JSON.stringify({ microserviceId: "x".repeat(129) })],
  ])("answers an error for a message with %s", async (_label, message) => {
    await start();
    const ws = open();
    ws.on("open", () => ws.send(message));

    await expect(nextMessage(ws)).resolves.toEqual({
      type: "error",
      code: "invalid-request",
      message: "A valid microserviceId is required.",
    });
    expect(deps.watchLogs).not.toHaveBeenCalled();
    ws.close();
  });

  it("closes the socket when the session expires", async () => {
    const exp = 2_000_000_000;
    await start({
      checkAccess: vi.fn().mockResolvedValue({ data: { exp } }),
      now: () => exp * 1000 - 100,
    });
    const ws = open();

    await expect(messagesUntilClosed(ws)).resolves.toEqual({
      messages: [
        {
          type: "error",
          code: "session-expired",
          message: "Your session has expired: sign in again.",
        },
      ],
      code: 1008,
      reason: "Session expired",
    });
  });

  it("tells the end of the stream as a message, not as a line", async () => {
    await start();
    const ws = open();
    ws.on("open", () => ws.send(JSON.stringify({ microserviceId: "svc" })));
    await vi.waitFor(() => expect(streams).toHaveLength(1));

    const received = nextMessage(ws);
    streams[0]?.end();

    await expect(received).resolves.toEqual({ type: "end" });
    ws.close();
  });

  it.each([
    [
      "no container",
      new ResponseModel<NodeJS.ReadableStream>("tx").withError(
        DomainErrorCodes.ENTITY_NOT_FOUND,
        "No container for svc.",
      ),
      { type: "error", code: "not-found", message: "No container for svc." },
    ],
    [
      "no stream",
      new ResponseModel<NodeJS.ReadableStream>("tx"),
      {
        type: "error",
        code: "not-found",
        message: "No logs found for the service svc.",
      },
    ],
    [
      "a failed request",
      new ResponseModel<NodeJS.ReadableStream>("tx").withError(
        DomainErrorCodes.SYSTEM_ERROR,
        "",
      ),
      {
        type: "error",
        code: "read-failed",
        message: "Could not read the logs.",
      },
    ],
  ])(
    "answers a typed error for %s, without the response model",
    async (_label, response, expected) => {
      await start({ watchLogs: vi.fn().mockResolvedValue(response) });
      const ws = open();
      ws.on("open", () => ws.send(JSON.stringify({ microserviceId: "svc" })));

      await expect(nextMessage(ws)).resolves.toEqual(expected);
      ws.close();
    },
  );

  it("answers a typed error when the logs request throws", async () => {
    await start({ watchLogs: vi.fn().mockRejectedValue(new Error("down")) });
    const ws = open();
    ws.on("open", () => ws.send(JSON.stringify({ microserviceId: "svc" })));

    await expect(nextMessage(ws)).resolves.toEqual({
      type: "error",
      code: "read-failed",
      message: "Could not read the logs.",
    });
    ws.close();
  });

  // SRV-21: nginx closes a socket silent for 60 s; the pings keep it open
  it("pings an open socket while its logs are quiet", async () => {
    await start({ heartbeatMs: 20 });
    const ws = open();
    let pings = 0;
    ws.on("ping", () => {
      pings += 1;
    });
    await opened(ws);

    await vi.waitFor(() => expect(pings).toBeGreaterThanOrEqual(3));
    expect(ws.readyState).toBe(WebSocket.OPEN);
    ws.close();
  });

  it("ends a socket that did not answer the previous ping", async () => {
    await start({ heartbeatMs: 40 });
    const ws = open("https://app.variamos.com", { autoPong: false });
    const ended = closed(ws);
    ws.on("open", () => ws.send(JSON.stringify({ microserviceId: "svc" })));

    await expect(ended).resolves.toMatchObject({ code: 1006 });
    await vi.waitFor(() => expect(streams[0]?.destroyed).toBe(true));
    expect(sockets.clients.size).toBe(0);
  });
});
