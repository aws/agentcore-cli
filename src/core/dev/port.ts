import { AgentCoreCLIError, ERROR_SOURCE, InputValidationError } from "../../errors";
import type { ProjectRuntime } from "../../projectSchemas/runtime";
import type { PortChecker } from "../../io";

const MAX_PORT_ATTEMPTS = 100;
export const DEV_PORTS = { HTTP: 8080, AGUI: 8080, MCP: 8000, A2A: 9000 } as const;

export type DevPort = {
  port: number;
  requestedPort: number;
};

export class PortInUseError extends AgentCoreCLIError {
  constructor(port: number) {
    super(
      `Port ${port} is already in use. Find the process with ` +
        `'lsof -i :${port}' (macOS/Linux) or 'netstat -ano | findstr :${port}' (Windows), ` +
        "then stop it or choose a different --port.",
      { source: ERROR_SOURCE.USER },
    );
  }
}

export async function resolveDevPort(
  protocol: ProjectRuntime["protocol"],
  explicitPort: number | undefined,
  checkPort: PortChecker,
  signal: AbortSignal,
): Promise<DevPort> {
  return findFreePort(DEV_PORTS[protocol ?? "HTTP"], explicitPort, checkPort, signal);
}

export type BoxDevPorts = ReadonlyMap<
  string,
  { readonly ingress: number; readonly workload: number }
>;

export async function resolveRuntimeDevPort(
  runtime: Pick<ProjectRuntime, "name" | "protocol">,
  explicitPort: number | undefined,
  checkPort: PortChecker,
  signal: AbortSignal,
  boxPorts: BoxDevPorts = new Map(),
): Promise<DevPort> {
  const own = boxPorts.get(runtime.name);
  const blocked = new Set<number>();
  for (const [name, pair] of boxPorts) {
    if (name === runtime.name) continue;
    blocked.add(pair.ingress);
    blocked.add(pair.workload);
  }
  if (own !== undefined) {
    blocked.add(own.workload);
    blocked.delete(own.ingress);
  }
  return findFreePort(
    own?.ingress ?? DEV_PORTS[runtime.protocol ?? "HTTP"],
    explicitPort,
    async (candidate, checkSignal) => !blocked.has(candidate) && checkPort(candidate, checkSignal),
    signal,
  );
}

/** Resolve distinct ports for runtimes before launching any of them. */
export async function resolveDevPorts(
  runtimes: ProjectRuntime[],
  explicitPort: number | undefined,
  checkPort: PortChecker,
  signal: AbortSignal,
  boxPorts: BoxDevPorts = new Map(),
): Promise<Map<string, number>> {
  const ports = new Map<string, number>();
  const reservedPorts = new Set<number>();
  for (const runtime of runtimes) {
    const { port } = await resolveRuntimeDevPort(
      runtime,
      explicitPort,
      async (candidate, checkSignal) =>
        !reservedPorts.has(candidate) && checkPort(candidate, checkSignal),
      signal,
      boxPorts,
    );
    ports.set(runtime.name, port);
    reservedPorts.add(port);
  }

  return ports;
}

/**
 * Resolve a free port from `defaultPort`. An explicit port must be free or the
 * call fails; otherwise the next free port from the default up is taken.
 */
export async function findFreePort(
  defaultPort: number,
  explicitPort: number | undefined,
  checkPort: PortChecker,
  signal: AbortSignal,
): Promise<DevPort> {
  const requestedPort = explicitPort ?? defaultPort;

  if (await checkPort(requestedPort, signal)) {
    return { port: requestedPort, requestedPort };
  }

  if (explicitPort !== undefined) {
    throw new PortInUseError(requestedPort);
  }

  for (let port = requestedPort + 1; port < requestedPort + MAX_PORT_ATTEMPTS; port++) {
    if (await checkPort(port, signal)) return { port, requestedPort };
  }

  throw new InputValidationError(
    `No free port found in range ${requestedPort}-${requestedPort + MAX_PORT_ATTEMPTS - 1}.`,
  );
}
