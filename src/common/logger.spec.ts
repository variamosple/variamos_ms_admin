import logger from "./logger.js";
import { writeLogLine } from "./logOutput.js";
import { runWithRequestId } from "./requestContext.js";

const parseLine = (raw: unknown): Record<string, unknown> => {
  expect(typeof raw).toBe("string");
  const text = raw as string;
  expect(text.endsWith("\n")).toBe(true);
  expect(text.slice(0, -1)).not.toContain("\n");
  return JSON.parse(text) as Record<string, unknown>;
};

describe("logger", () => {
  beforeEach(() => {
    vi.mocked(writeLogLine).mockClear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("writes an error as its name and message in JSON on stderr, never its details", () => {
    const error = Object.assign(new Error("Request failed"), {
      config: { headers: { "x-internal-token": "secret-token" } },
    });

    logger.err(error);

    expect(writeLogLine).toHaveBeenCalledTimes(1);
    const [stream, raw] = vi.mocked(writeLogLine).mock.calls[0] ?? [];
    expect(stream).toBe("stderr");
    expect(String(raw)).not.toContain("secret-token");
    expect(parseLine(raw)).toMatchObject({
      level: "error",
      service: "variamos_ms_admin",
      msg: "Error: Request failed",
    });
  });

  it("writes an object as text, not its fields", () => {
    logger.warn({ password: "hunter2" });

    expect(writeLogLine).toHaveBeenCalledTimes(1);
    const [stream, raw] = vi.mocked(writeLogLine).mock.calls[0] ?? [];
    expect(stream).toBe("stderr");
    expect(String(raw)).not.toContain("hunter2");
    expect(parseLine(raw)).toMatchObject({
      level: "warn",
      service: "variamos_ms_admin",
      msg: "[object Object]",
    });
  });

  it("writes info lines as NDJSON on stdout without requestId outside a request", () => {
    logger.info("Server started");

    expect(writeLogLine).toHaveBeenCalledTimes(1);
    const [stream, raw] = vi.mocked(writeLogLine).mock.calls[0] ?? [];
    expect(stream).toBe("stdout");
    const entry = parseLine(raw);
    expect(entry).toMatchObject({
      level: "info",
      service: "variamos_ms_admin",
      msg: "Server started",
    });
    expect(typeof entry.time).toBe("string");
    expect("requestId" in entry).toBe(false);
  });

  it("automatically includes requestId from AsyncLocalStorage when inside a request", () => {
    const requestId = "0f1e2d3c4b5a69788796a5b4c3d2e1f0";

    runWithRequestId(requestId, () => {
      logger.info("Handling request");
    });

    const [stream, raw] = vi.mocked(writeLogLine).mock.calls[0] ?? [];
    expect(stream).toBe("stdout");
    expect(parseLine(raw)).toMatchObject({
      level: "info",
      service: "variamos_ms_admin",
      requestId,
      msg: "Handling request",
    });
  });

  it("routes stdout and stderr lines to the matching process streams", async () => {
    const stdout = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true);
    const stderr = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);
    const actual =
      await vi.importActual<typeof import("./logOutput.js")>("./logOutput.js");

    actual.writeLogLine("stdout", '{"level":"info"}\n');
    actual.writeLogLine("stderr", '{"level":"error"}\n');

    expect(stdout).toHaveBeenCalledWith('{"level":"info"}\n');
    expect(stderr).toHaveBeenCalledWith('{"level":"error"}\n');
  });
});
