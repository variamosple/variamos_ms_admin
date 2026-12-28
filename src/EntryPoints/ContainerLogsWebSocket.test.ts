import { createServer, type Server } from "node:http";
import { type AddressInfo, connect } from "node:net";
import { PassThrough } from "node:stream";
import { WebSocket } from "ws";
import logger from "#src/common/logger.js";
import { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import {
  attachContainerLogsWebSocket,
  CONTAINER_LOGS_PERMISSION,
  type ContainerLogsDependencies,
  checkLogsSessionAgain,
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
    checkSessionAgain: ReturnType<typeof vi.fn>;
    watchLogs: ReturnType<typeof vi.fn>;
  };
  const streams: PassThrough[] = [];

  const start = async (overrides: Partial<ContainerLogsDependencies> = {}) => {
    deps = {
      isAllowedOrigin: ALLOWED,
      checkAccess: vi.fn().mockResolvedValue({ data: {} }),
      checkSessionAgain: vi.fn().mockResolvedValue("allowed"),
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

  it("refuses the upgrade with 403 for a session without the logs permission", async () => {
    await start({
      checkAccess: vi.fn().mockResolvedValue({ errorCode: 403 }),
    });

    await expect(refused(open())).resolves.toContain("403");
    expect(deps.checkAccess).toHaveBeenCalledWith("session-token");
    expect(deps.watchLogs).not.toHaveBeenCalled();
  });

  it("refuses the upgrade with 401 for an invalid or revoked session token", async () => {
    await start({
      checkAccess: vi.fn().mockResolvedValue({ errorCode: 401 }),
    });

    await expect(refused(open())).resolves.toContain("401");
    expect(deps.checkAccess).toHaveBeenCalledWith("session-token");
    expect(deps.watchLogs).not.toHaveBeenCalled();
  });

  it("refuses the upgrade with 503 when access verification throws", async () => {
    await start({
      checkAccess: vi.fn().mockRejectedValue(new Error("cutoff store down")),
    });

    await expect(refused(open())).resolves.toContain("503");
    expect(logger.err).toHaveBeenCalledWith(
      expect.stringContaining("cutoff store down"),
    );
    expect(deps.watchLogs).not.toHaveBeenCalled();
  });

  it("reconstructs multi-byte UTF-8 characters split across log chunks", async () => {
    await start();
    const ws = open();
    ws.on("open", () => ws.send(JSON.stringify({ microserviceId: "svc" })));
    await vi.waitFor(() => expect(streams).toHaveLength(1));

    const euroBytes = Buffer.from("cost: €\n", "utf8");
    const splitAt = euroBytes.indexOf(0xe2) + 1;
    const messages: unknown[] = [];
    ws.on("message", (data) => {
      messages.push(JSON.parse(data.toString()));
    });

    streams[0]?.write(euroBytes.subarray(0, splitAt));
    streams[0]?.write(euroBytes.subarray(splitAt));
    streams[0]?.end();

    await vi.waitFor(() => expect(messages).toContainEqual({ type: "end" }));
    const combined = messages
      .filter(
        (m): m is { type: "line"; text: string } =>
          typeof m === "object" &&
          m !== null &&
          (m as { type?: string }).type === "line",
      )
      .map((m) => m.text)
      .join("");
    expect(combined).toBe("cost: €\n");
    ws.close();
  });

  it("absorbs stream errors emitted when discarding an orphaned log stream", async () => {
    let resolveLogs: (res: ResponseModel<NodeJS.ReadableStream>) => void =
      () => {};
    let requested = false;
    const stream = new PassThrough();
    stream.destroy = () => {
      stream.emit("error", new Error("ECONNRESET"));
      return stream;
    };
    await start({
      watchLogs: vi.fn().mockImplementation(
        () =>
          new Promise<ResponseModel<NodeJS.ReadableStream>>((resolve) => {
            requested = true;
            resolveLogs = resolve;
          }),
      ),
    });
    const ws = open();
    await opened(ws);
    ws.send(JSON.stringify({ microserviceId: "svc" }));
    await vi.waitFor(() => expect(requested).toBe(true));

    ws.close();
    await closed(ws);
    resolveLogs(
      new ResponseModel<NodeJS.ReadableStream>("tx").withResponse(stream),
    );
    await new Promise((resolve) => {
      setTimeout(resolve, 20);
    });
    expect(server.listening).toBe(true);
  });

  it("closes a slow consumer when outbound buffer exceeds maxBufferedBytes", async () => {
    await start({ maxBufferedBytes: 32 });
    const ws = open();
    await opened(ws);
    ws.send(JSON.stringify({ microserviceId: "svc" }));
    await vi.waitFor(() => expect(streams).toHaveLength(1));

    const serverClient = [...sockets.clients][0];
    expect(serverClient).toBeDefined();
    if (serverClient) {
      vi.spyOn(serverClient, "bufferedAmount", "get").mockReturnValue(64);
    }

    const done = closed(ws);
    streams[0]?.write("burst line\n");

    await expect(done).resolves.toEqual({
      code: 1008,
      reason: "Slow consumer",
    });
    await vi.waitFor(() => expect(streams[0]?.destroyed).toBe(true));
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

  // A session whose token expires 100 ms after the socket opens, and was
  // issued one second before its expiry: the next check is a second later
  const EXP = 2_000_000_000;
  const expiringSession = (
    checkSessionAgain: ContainerLogsDependencies["checkSessionAgain"],
    data: { sub?: string; iat?: number; exp: number } = {
      sub: "admin-1",
      iat: EXP - 1,
      exp: EXP,
    },
  ) => ({
    checkAccess: vi.fn().mockResolvedValue({ data }),
    checkSessionAgain: vi.fn(checkSessionAgain),
    now: () => EXP * 1000 - 100,
  });

  const SESSION_EXPIRED_MESSAGE = {
    type: "error",
    code: "session-expired",
    message: "Your session has expired: sign in again.",
  };

  it("closes the socket when the session expires", async () => {
    await start(expiringSession(async () => "session-expired"));
    const ws = open();

    await expect(messagesUntilClosed(ws)).resolves.toEqual({
      messages: [SESSION_EXPIRED_MESSAGE],
      code: 1008,
      reason: "Session expired",
    });
    expect(deps.checkSessionAgain).toHaveBeenCalledWith("admin-1", {
      iat: EXP - 1,
      auth_time: undefined,
    });
  });

  it("keeps the socket while the account may read the logs, checking it each token lifetime", async () => {
    let checks = 0;
    await start(
      expiringSession(async () => {
        checks += 1;
        return checks < 2 ? "allowed" : "session-expired";
      }),
    );
    const ws = open();
    const opened = Date.now();

    await expect(messagesUntilClosed(ws)).resolves.toEqual({
      messages: [SESSION_EXPIRED_MESSAGE],
      code: 1008,
      reason: "Session expired",
    });
    // Open past the first expiry, closed at the second check, a lifetime later
    expect(deps.checkSessionAgain).toHaveBeenCalledTimes(2);
    expect(Date.now() - opened).toBeGreaterThanOrEqual(900);
  });

  it("closes the socket of an account that lost the logs permission", async () => {
    await start(expiringSession(async () => "access-denied"));
    const ws = open();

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
  });

  it.each([
    ["could not be read", async () => "unchecked" as const],
    [
      "threw",
      async (): Promise<"allowed"> => {
        throw new Error("database down");
      },
    ],
  ])(
    "lets the screen reconnect when the account %s",
    async (_label, checkSessionAgain) => {
      await start(expiringSession(checkSessionAgain));
      const ws = open();

      await expect(messagesUntilClosed(ws)).resolves.toEqual({
        messages: [
          {
            type: "error",
            code: "read-failed",
            message:
              "The session could not be checked again: resume to reconnect.",
          },
        ],
        code: 1011,
        reason: "Session not checked",
      });
    },
  );

  it.each([
    ["no account", { iat: EXP - 1, exp: EXP }],
    ["no issue date", { sub: "admin-1", exp: EXP }],
  ])(
    "closes at the expiry a token with %s, as before",
    async (_label, data) => {
      await start(expiringSession(async () => "allowed", data));
      const ws = open();

      await expect(messagesUntilClosed(ws)).resolves.toEqual({
        messages: [SESSION_EXPIRED_MESSAGE],
        code: 1008,
        reason: "Session expired",
      });
      expect(deps.checkSessionAgain).not.toHaveBeenCalled();
    },
  );

  it("does not watch the session or leak a slot when upgrade is aborted during access check", async () => {
    type Access = Awaited<ReturnType<ContainerLogsDependencies["checkAccess"]>>;
    let grant: (value: Access) => void = () => {};
    await start({
      ...expiringSession(async () => "allowed"),
      maxSockets: 1,
      checkAccess: vi.fn(
        () =>
          new Promise<Access>((resolve) => {
            grant = resolve;
          }),
      ),
    });
    const ws = open();
    ws.on("error", () => {});
    await vi.waitFor(() => expect(deps.checkAccess).toHaveBeenCalledTimes(1));
    ws.terminate();
    grant({ data: { sub: "admin-1", iat: EXP - 1, exp: EXP } });

    await new Promise((resolve) => {
      setTimeout(resolve, 200);
    });
    expect(deps.checkSessionAgain).not.toHaveBeenCalled();
  });

  it("stops checking the session once the socket is closed", async () => {
    await start(expiringSession(async () => "allowed"));
    const ws = open();
    await opened(ws);
    const done = closed(ws);
    ws.close();
    await done;

    await new Promise((resolve) => {
      setTimeout(resolve, 300);
    });
    expect(deps.checkSessionAgain).not.toHaveBeenCalled();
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

describe("checkLogsSessionAgain", () => {
  const accountsAnswering = (
    response: ResponseModel<{ permissions?: string[] }>,
  ) => ({ sessionUser: vi.fn().mockResolvedValue(response) });

  it("allows an open account that holds the logs permission", async () => {
    const accounts = accountsAnswering(
      new ResponseModel<{ permissions?: string[] }>("tx").withResponse({
        permissions: ["users::query", CONTAINER_LOGS_PERMISSION],
      }),
    );

    await expect(checkLogsSessionAgain(accounts, "admin-1")).resolves.toBe(
      "allowed",
    );
    expect(accounts.sessionUser.mock.calls[0]?.[0]).toMatchObject({
      data: "admin-1",
    });
  });

  it("refuses an account without the logs permission", async () => {
    const accounts = accountsAnswering(
      new ResponseModel<{ permissions?: string[] }>("tx").withResponse({
        permissions: ["users::query"],
      }),
    );

    await expect(checkLogsSessionAgain(accounts, "admin-1")).resolves.toBe(
      "access-denied",
    );
  });

  it.each([
    [DomainErrorCodes.ENTITY_NOT_FOUND, "a missing account"],
    [DomainErrorCodes.INVALID_INPUT, "a closed account"],
  ])("ends the session of %s (%s)", async (code) => {
    const accounts = accountsAnswering(
      new ResponseModel<{ permissions?: string[] }>("tx").withError(
        code,
        "refused",
      ),
    );

    await expect(checkLogsSessionAgain(accounts, "admin-1")).resolves.toBe(
      "session-expired",
    );
  });

  it("ends the session of an answer without account", async () => {
    const accounts = accountsAnswering(
      new ResponseModel<{ permissions?: string[] }>("tx"),
    );

    await expect(checkLogsSessionAgain(accounts, "admin-1")).resolves.toBe(
      "session-expired",
    );
  });

  // As session-info: a cut session or one past 7 days ends (EV-163)
  describe("with the times of the socket's token", () => {
    const allowed = () =>
      accountsAnswering(
        new ResponseModel<{ permissions?: string[] }>("tx").withResponse({
          permissions: [CONTAINER_LOGS_PERMISSION],
        }),
      );
    const signIn = Math.floor(Date.now() / 1000) - 60;

    it("keeps a session signed in after the cut", async () => {
      const cutoffs = { cutoffOf: vi.fn().mockResolvedValue(signIn - 1) };

      await expect(
        checkLogsSessionAgain(allowed(), "admin-1", {
          times: { auth_time: signIn, iat: signIn },
          cutoffs,
        }),
      ).resolves.toBe("allowed");
      expect(cutoffs.cutoffOf).toHaveBeenCalledWith("admin-1");
    });

    it("ends a session signed in before the cut", async () => {
      const accounts = allowed();

      await expect(
        checkLogsSessionAgain(accounts, "admin-1", {
          times: { iat: signIn },
          cutoffs: { cutoffOf: vi.fn().mockResolvedValue(signIn + 1) },
        }),
      ).resolves.toBe("session-expired");
      expect(accounts.sessionUser).not.toHaveBeenCalled();
    });

    it("ends a session signed in more than 7 days ago", async () => {
      await expect(
        checkLogsSessionAgain(allowed(), "admin-1", {
          times: { auth_time: signIn - 7 * 24 * 3600 },
          cutoffs: { cutoffOf: vi.fn().mockResolvedValue(null) },
        }),
      ).resolves.toBe("session-expired");
    });

    it("decides nothing when the cutoff could not be read", async () => {
      await expect(
        checkLogsSessionAgain(allowed(), "admin-1", {
          times: { auth_time: signIn },
          cutoffs: { cutoffOf: vi.fn().mockRejectedValue(new Error("down")) },
        }),
      ).resolves.toBe("unchecked");
    });
  });

  it("decides nothing when the account could not be read", async () => {
    const accounts = accountsAnswering(
      new ResponseModel<{ permissions?: string[] }>("tx").withError(
        DomainErrorCodes.SYSTEM_ERROR,
        "Internal server error",
      ),
    );

    await expect(checkLogsSessionAgain(accounts, "admin-1")).resolves.toBe(
      "unchecked",
    );
  });
});
