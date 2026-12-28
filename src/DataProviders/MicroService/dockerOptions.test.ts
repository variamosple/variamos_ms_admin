import { DOCKER_TIMEOUT_MS, dockerOptionsOf } from "./dockerOptions.js";

const SOCKET = "/var/run/docker.sock";

describe("dockerOptionsOf (EV-71 lot 2)", () => {
  it("opens the socket with an explicit 10 s timeout when no proxy is named", () => {
    expect(dockerOptionsOf({ host: "", socketPath: SOCKET })).toEqual({
      socketPath: SOCKET,
      timeout: DOCKER_TIMEOUT_MS,
    });
    expect(dockerOptionsOf({ host: "  ", socketPath: SOCKET })).toEqual({
      socketPath: SOCKET,
      timeout: DOCKER_TIMEOUT_MS,
    });
  });

  it("goes through the socket proxy named by DOCKER_HOST, over HTTP, with timeout", () => {
    expect(
      dockerOptionsOf({
        host: "tcp://docker-socket-proxy:2375",
        socketPath: SOCKET,
      }),
    ).toEqual({
      protocol: "http",
      host: "docker-socket-proxy",
      port: 2375,
      timeout: DOCKER_TIMEOUT_MS,
    });
    expect(
      dockerOptionsOf({ host: "http://proxy:2380", socketPath: "" }),
    ).toEqual({
      protocol: "http",
      host: "proxy",
      port: 2380,
      timeout: DOCKER_TIMEOUT_MS,
    });
  });

  it("takes 2375, the proxy's port, when DOCKER_HOST names none", () => {
    expect(dockerOptionsOf({ host: "tcp://proxy", socketPath: "" })).toEqual({
      protocol: "http",
      host: "proxy",
      port: 2375,
      timeout: DOCKER_TIMEOUT_MS,
    });
  });

  it("reads a unix socket written as DOCKER_HOST with timeout", () => {
    expect(
      dockerOptionsOf({ host: "unix:///run/docker.sock", socketPath: SOCKET }),
    ).toEqual({ socketPath: "/run/docker.sock", timeout: DOCKER_TIMEOUT_MS });
  });

  it("sets DOCKER_TIMEOUT_MS to 10 seconds", () => {
    expect(DOCKER_TIMEOUT_MS).toBe(10_000);
  });

  it.each(["https://proxy:2376", "ssh://user@host"])(
    "refuses %j, which the proxy does not speak",
    (host) => {
      expect(() => dockerOptionsOf({ host, socketPath: SOCKET })).toThrow(
        "DOCKER_HOST must be tcp://<host>:<port> or unix://<path>",
      );
    },
  );
});
