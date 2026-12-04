import type Docker from "dockerode";
import type { ServiceDefinition } from "#src/Domain/MicroService/Entity/ServiceDefinition.js";
import {
  belongsTo,
  containerIpsOf,
  isMonitoredContainer,
} from "./dockerContainers.js";

describe("isMonitoredContainer", () => {
  test("accepts a container that explicitly opts in", () => {
    expect(isMonitoredContainer({ "variamos.service.monitored": "true" })).toBe(
      true,
    );
  });

  test("rejects a compose container without the monitored label, even with a variamos name", () => {
    expect(
      isMonitoredContainer({
        "com.docker.compose.service": "variamos-web",
        "com.docker.compose.project": "variamos_main",
      }),
    ).toBe(false);
  });

  test("rejects a container whose monitored label is not true", () => {
    expect(
      isMonitoredContainer({ "variamos.service.monitored": "false" }),
    ).toBe(false);
  });

  test("rejects a container without labels", () => {
    expect(isMonitoredContainer({})).toBe(false);
  });
});

describe("containerIpsOf", () => {
  test("returns the IP of the container on every network", () => {
    expect(
      containerIpsOf({
        NetworkSettings: {
          Networks: {
            "net-a": { IPAddress: "172.19.0.8" },
            "net-b": { IPAddress: "172.20.0.3" },
          },
        },
      }),
    ).toEqual(["172.19.0.8", "172.20.0.3"]);
  });

  test("skips networks without an address", () => {
    expect(
      containerIpsOf({
        NetworkSettings: { Networks: { host: { IPAddress: "" } } },
      }),
    ).toEqual([]);
  });

  test("returns no IP when the container has no network settings", () => {
    expect(containerIpsOf({})).toEqual([]);
  });
});

describe("belongsTo (MET-29)", () => {
  const languages = {
    name: "variamos_ms_languages",
    containerNamePattern: "variamos-ms-languages",
  } as ServiceDefinition;
  const container = (
    name: string,
    labels: Record<string, string>,
  ): Docker.ContainerInfo =>
    ({ Names: [`/${name}`], Labels: labels }) as Docker.ContainerInfo;
  const monitored = { "variamos.service.monitored": "true" };

  it("takes a monitored container of the service, by label or compose name", () => {
    expect(
      belongsTo(
        container("x", {
          ...monitored,
          "variamos.service.name": "variamos_ms_languages",
        }),
        languages,
      ),
    ).toBe(true);
    expect(
      belongsTo(
        container("languages-2", {
          ...monitored,
          "com.docker.compose.service": "variamos-ms-languages",
        }),
        languages,
      ),
    ).toBe(true);
  });

  it("leaves a container that is not monitored, whatever its name", () => {
    expect(belongsTo(container("variamos-ms-languages", {}), languages)).toBe(
      false,
    );
  });

  // The development kit counted its fronts as replicas of their service:
  // "admin-ui" next to "admin", in the same compose project (EV-160 lot 1)
  it.each([
    ["variamos_ms_admin", "admin"],
    ["variamos_ms_languages", "languages"],
    ["variamos_ms_laboratory", "laboratory"],
  ])(
    "leaves the front of %s, named after its compose service",
    (name, service) => {
      const project = { "com.docker.compose.project": "variamos-kit" };
      const backEnd = container(`variamos-kit-${service}-1`, {
        ...project,
        ...monitored,
        "com.docker.compose.service": service,
        "variamos.service.name": name,
      });
      const def = { name, containerNamePattern: service } as ServiceDefinition;

      expect(belongsTo(backEnd, def)).toBe(true);
      expect(
        belongsTo(
          container(`variamos-kit-${service}-ui-1`, {
            ...project,
            "com.docker.compose.service": `${service}-ui`,
          }),
          def,
        ),
      ).toBe(false);
    },
  );

  it("leaves a monitored container whose name only contains the service", () => {
    expect(
      belongsTo(
        container("old-variamos-ms-languages-copy", monitored),
        languages,
      ),
    ).toBe(false);
  });
});
