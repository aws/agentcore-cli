import { describe, expect, test } from "bun:test";
import type { PortChecker } from "../../io";
import type { ProjectRuntime } from "../../projectSchemas/runtime";
import { PortInUseError, resolveDevPort, resolveDevPorts, resolveRuntimeDevPort } from "./port";

const signal = new AbortController().signal;

describe("resolveDevPort", () => {
  test.each([
    ["HTTP", 8080],
    ["AGUI", 8080],
    ["MCP", 8000],
    ["A2A", 9000],
  ] as const)("uses the %s default", async (protocol, port) => {
    expect(await resolveDevPort(protocol, undefined, async () => true, signal)).toEqual({
      port,
      requestedPort: port,
    });
  });

  test("walks up from occupied defaults", async () => {
    const checked: number[] = [];
    const check: PortChecker = async (port) => {
      checked.push(port);
      return port === 8002;
    };

    expect(await resolveDevPort("MCP", undefined, check, signal)).toEqual({
      port: 8002,
      requestedPort: 8000,
    });
    expect(checked).toEqual([8000, 8001, 8002]);
  });

  test("accepts a free explicit port and rejects an occupied one", async () => {
    expect(await resolveDevPort("A2A", 4567, async () => true, signal)).toEqual({
      port: 4567,
      requestedPort: 4567,
    });
    const occupied = resolveDevPort("A2A", 4567, async () => false, signal);
    await expect(occupied).rejects.toBeInstanceOf(PortInUseError);
    await expect(occupied).rejects.toThrow("lsof -i :4567");
  });

  test("bounds the default search", async () => {
    await expect(resolveDevPort("HTTP", undefined, async () => false, signal)).rejects.toThrow(
      "No free port found in range 8080-8179",
    );
  });
});

const http = (name: string) => ({ name, protocol: "HTTP" }) as ProjectRuntime;
const BOX_PORTS = new Map([
  ["agent", { ingress: 8080, workload: 8081 }],
  ["second", { ingress: 8082, workload: 8083 }],
]);

describe("resolveDevPorts with box runtimes", () => {
  test("gives each box runtime the ingress port of its profile", async () => {
    const ports = await resolveDevPorts(
      [http("agent"), http("second")],
      undefined,
      async () => true,
      signal,
      BOX_PORTS,
    );
    expect(Object.fromEntries(ports)).toEqual({ agent: 8080, second: 8082 });
  });

  test("keeps another runtime off every port of a box runtime, whatever the order", async () => {
    const ports = await resolveDevPorts(
      [http("plain"), http("agent"), http("second")],
      undefined,
      async () => true,
      signal,
      BOX_PORTS,
    );
    expect(Object.fromEntries(ports)).toEqual({ agent: 8080, second: 8082, plain: 8084 });
  });

  test("gives runtimes without box ports the protocol default, as before", async () => {
    const ports = await resolveDevPorts(
      [http("one"), http("two")],
      undefined,
      async () => true,
      signal,
    );
    expect(Object.fromEntries(ports)).toEqual({ one: 8080, two: 8081 });
  });
});

describe("resolveRuntimeDevPort", () => {
  test("starts a box runtime at its own ingress port", async () => {
    expect(
      await resolveRuntimeDevPort(http("second"), undefined, async () => true, signal, BOX_PORTS),
    ).toEqual({ port: 8082, requestedPort: 8082 });
  });

  test("starts another runtime past the ports of every box runtime", async () => {
    expect(
      await resolveRuntimeDevPort(http("plain"), undefined, async () => true, signal, BOX_PORTS),
    ).toEqual({ port: 8084, requestedPort: 8080 });
  });

  test("keeps the ingress port of each of two box runtimes that share it", async () => {
    const shared = new Map([
      ["agent", { ingress: 8080, workload: 8081 }],
      ["second", { ingress: 8080, workload: 8081 }],
    ]);
    expect(
      await resolveRuntimeDevPort(http("second"), undefined, async () => true, signal, shared),
    ).toEqual({ port: 8080, requestedPort: 8080 });
  });
});
