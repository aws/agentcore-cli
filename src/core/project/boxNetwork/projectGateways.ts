/**
 * The gateways of the project that a boxed agent calls through its runtime's Box gateway. A runtime
 * without a box gets each gateway without `boundRuntime` in `AGENTCORE_GATEWAY_<NAME>_URL`. On
 * AgentCore Runtime, the boxed agent gets the same variable for each gateway that
 * {@link projectGatewaysOf} gives it, and box sends each call to that gateway's host to a Box
 * gateway target that names that gateway (`passthrough.gateway`). Box takes that host as an MCP
 * server, so the agent can call the MCP tools of the gateway, and not its HTTP targets.
 */
import { createHash } from "node:crypto";
import {
  NON_MCP_TARGET_TYPES,
  type AgentCoreGateway,
  type AgentCoreGatewayTarget,
} from "../../../projectSchemas/gateway";
import { gatewayDiscoveryPrefix, type ProjectSpec } from "../../../projectSchemas/project";
import type { ProjectRuntime } from "../../../projectSchemas/runtime";
import type { PassthroughGatewayCheck } from "../backends/cdk/compatibility";
import { BOX_EGRESS_TARGET_PREFIX, targetNameFor } from "./egress";

/** A gateway of the project that a boxed runtime calls through its Box gateway. */
export interface BoxProjectGateway {
  /** The gateway's name in agentcore.json, and the name of its `[mcp]` server on the Runtime. */
  readonly name: string;
  /** The target of the Box gateway that calls it. */
  readonly target: string;
  /** The prefix of the variables the CDK library sets for it: `<prefix>_URL` and `<prefix>_HOST`. */
  readonly variablePrefix: string;
  /** How the Box gateway authenticates to it: with its role for `AWS_IAM`, with nothing for `NONE`. */
  readonly auth: "iam" | "none";
}

/** The start of the name of each Box gateway target that calls a gateway of the project. */
const PROJECT_GATEWAY_TARGET_PREFIX = "gateway-";

/** The longest name of a gateway target, as AgentCore takes it. */
const MAX_TARGET_NAME = 100;

/**
 * The Box gateway target name for the gateway `name`: `egress-gateway-<name>` when that name keeps
 * `name` whole. When {@link targetNameFor} changes it, as for `a--b` or a name that is too long,
 * the name ends in 8 hex digits of the SHA-256 of `name`, so two gateways never share a target.
 */
function projectGatewayTargetName(name: string): string {
  const plain = `${BOX_EGRESS_TARGET_PREFIX}${PROJECT_GATEWAY_TARGET_PREFIX}${name}`;
  if (targetNameFor(`${PROJECT_GATEWAY_TARGET_PREFIX}${name}`) === plain) return plain;
  const suffix = createHash("sha256").update(name).digest("hex").slice(0, 8);
  const room = MAX_TARGET_NAME - BOX_EGRESS_TARGET_PREFIX.length - suffix.length - 1;
  const kept = targetNameFor(`${PROJECT_GATEWAY_TARGET_PREFIX}${name}`)!
    .slice(BOX_EGRESS_TARGET_PREFIX.length)
    .slice(0, room)
    .replace(/-+$/, "");
  return `${BOX_EGRESS_TARGET_PREFIX}${kept}-${suffix}`;
}

/**
 * Why a boxed agent on AgentCore Runtime gets no route to `gateway`, in the order build checks it;
 * undefined when it gets one. `bound`: a Box gateway, which belongs to its runtime. `custom-jwt`:
 * the Box gateway signs only with its IAM role, so it cannot get the gateway's token. `http-only`:
 * each target of the gateway is an HTTP target ({@link isHttpTarget}), and box parses each POST to
 * the gateway's host as an MCP message, so it would refuse each POST to them. The one rule for
 * {@link projectGatewaysOf}, {@link gatewayNotices}, and the step that removes a gateway's target.
 */
export function unroutedReason(
  gateway: Pick<AgentCoreGateway, "targets" | "boundRuntime" | "authorizerType">,
): "bound" | "custom-jwt" | "http-only" | undefined {
  if (gateway.boundRuntime !== undefined) return "bound";
  if (gateway.authorizerType === "CUSTOM_JWT") return "custom-jwt";
  if (isHttpOnlyGateway(gateway)) return "http-only";
  return undefined;
}

/**
 * The gateways of `spec` that `runtime` calls through its Box gateway: each gateway with no
 * {@link unroutedReason}, as the CDK library binds each gateway without `boundRuntime` to a runtime
 * without a box. A `PRIVATE_VPC` runtime gets none. `add gateway`, `add gateway-target`,
 * `remove gateway-target`, and `add runtime` give the {@link gatewayNotices} of a gateway that gets
 * no route, or that has HTTP targets. When `check` does not accept `passthrough.gateway`, the
 * runtime gets none, and one warning names them and says why.
 */
export function projectGatewaysOf(
  spec: ProjectSpec,
  runtime: Pick<ProjectRuntime, "name" | "containment">,
  check: PassthroughGatewayCheck = { accepts: true },
): { gateways: BoxProjectGateway[]; warnings: string[] } {
  const gateways: BoxProjectGateway[] = [];
  const warnings: string[] = [];
  if (runtime.containment === "PRIVATE_VPC") return { gateways, warnings };
  for (const gateway of spec.agentCoreGateways) {
    if (unroutedReason(gateway) !== undefined) continue;
    gateways.push({
      name: gateway.name,
      target: projectGatewayTargetName(gateway.name),
      variablePrefix: gatewayDiscoveryPrefix(gateway),
      auth: gateway.authorizerType === "AWS_IAM" ? "iam" : "none",
    });
  }
  if (!check.accepts && gateways.length > 0) {
    warnings.push(
      `The gateways ${gatewayList(gateways.map(({ name }) => name))} of this project get no ` +
        `route for a boxed agent on AgentCore Runtime, because ${uncheckedBecause(check)}`,
    );
    return { gateways: [], warnings };
  }
  return { gateways, warnings };
}

/**
 * The Box gateway target that calls `gateway`, signed for AgentCore for an `AWS_IAM` gateway. The
 * CDK library sets its endpoint, signs in the region of the stack, where the gateway is, and grants
 * the Box gateway's role `InvokeGateway`. Thus the target has no region.
 */
export function projectGatewayTargetFor(gateway: BoxProjectGateway): AgentCoreGatewayTarget {
  return {
    name: gateway.target,
    targetType: "passthrough",
    passthrough: { gateway: gateway.name, protocolType: "CUSTOM" },
    ...(gateway.auth === "iam" && {
      outboundAuth: { type: "GATEWAY_IAM_ROLE", service: "bedrock-agentcore" },
    }),
  };
}

/** Why build writes no gateway target, from the check of the CDK library, and how to fix it. */
export function uncheckedBecause(
  check: Extract<PassthroughGatewayCheck, { accepts: false }>,
): string {
  const library = "the @aws/agentcore-cdk in agentcore/cdk";
  switch (check.reason) {
    case "refuses":
      return (
        `${library} does not accept passthrough.gateway. Update @aws/agentcore-cdk in ` +
        "agentcore/cdk/package.json to a version that accepts it, then build again."
      );
    case "not-installed":
      return (
        "build found no @aws/agentcore-cdk in agentcore/cdk. Run npm install in agentcore/cdk, " +
        "then build again."
      );
    case "no-node":
      return `build cannot run node to check ${library}. Put node on PATH, then build again.`;
    case "timed-out":
      return `the check of ${library} took more than 60 seconds. Build again.`;
    case "failed":
      return `the check of ${library} failed: ${check.detail ?? "no error message"}. Build again.`;
  }
}

/**
 * The names of the gateways of `spec` that a boxed runtime of `runtimes` calls through its Box
 * gateway, each one time: the gateways that need the check of the CDK library.
 */
export function reachedGatewayNames(
  spec: ProjectSpec,
  runtimes: readonly Pick<ProjectRuntime, "name" | "containment">[],
): string[] {
  const names = runtimes.flatMap((runtime) =>
    projectGatewaysOf(spec, runtime).gateways.map(({ name }) => name),
  );
  return [...new Set(names)];
}

/** The quoted names of `names`, as a list in a sentence: `'a', 'b' and 'c'`. */
export function gatewayList(names: readonly string[]): string {
  const quoted = names.map((name) => `'${name}'`);
  return quoted.length > 1 ? `${quoted.slice(0, -1).join(", ")} and ${quoted.at(-1)}` : quoted[0]!;
}

/**
 * What a command that writes a `CUSTOM_JWT` gateway tells the user about it in a Box project. When
 * `httpOnly`, its targets are all HTTP targets, so `AWS_IAM` would not give it a route either.
 */
export function customJwtGatewayNotice(gatewayName: string, httpOnly = false): string {
  return (
    `the gateway '${gatewayName}' takes CUSTOM_JWT tokens, and a Box gateway signs only with its ` +
    `IAM role, so a boxed agent cannot call '${gatewayName}' on AgentCore Runtime, and build adds ` +
    "no route to it. " +
    (httpOnly
      ? `Each target of '${gatewayName}' is an HTTP target too, and ${HTTP_UNSUPPORTED}`
      : "Set its authorizerType to AWS_IAM to let a boxed agent call it")
  );
}

/**
 * Whether `target` is an HTTP target, whose POSTs box refuses on the MCP route to its gateway:
 * `httpRuntime`, or `passthrough`. A `passthrough` target with `protocolType` `MCP` counts as HTTP
 * too: a boxed agent calls the MCP servers that a gateway's own MCP targets serve, and a chain of
 * gateways that ends at an MCP server is out of scope.
 */
export function isHttpTarget(target: Pick<AgentCoreGatewayTarget, "targetType">): boolean {
  return NON_MCP_TARGET_TYPES.includes(target.targetType);
}

export function boxGatewayRoutesTarget(
  target: Pick<AgentCoreGatewayTarget, "targetType" | "passthrough">,
): boolean {
  return target.targetType === "passthrough" && target.passthrough?.endpoint !== undefined;
}

export function boxGatewayTargetNotice(
  gateway: string,
  runtime: string,
  profileFile: string,
  target: Pick<AgentCoreGatewayTarget, "name" | "targetType" | "passthrough">,
): string {
  const entries =
    `an [egress.<name>] entry for a host, or an [mcp.<name>] server with type = "http" for a ` +
    `remote MCP server, to ${profileFile}, and permit it in that profile's policy`;
  if (boxGatewayRoutesTarget(target)) {
    const host = new URL(target.passthrough!.endpoint!).host;
    return (
      `'${gateway}' is the Box gateway of runtime '${runtime}', whose agent runs in a box. The ` +
      `box calls ${host} through the target '${target.name}' only when the policy of ` +
      `${profileFile} permits ${host}. Build makes the targets of this gateway from that ` +
      `profile, so you do not need to add them by hand: add ${entries}`
    );
  }
  return (
    `'${gateway}' is the Box gateway of runtime '${runtime}', whose agent runs in a box, and the ` +
    `box cannot call its ${target.targetType} target '${target.name}': on AgentCore Runtime, ` +
    "build gives the box a route only to a passthrough target with an endpoint. To let the agent " +
    `call a host or a tool, add ${entries}. Build then makes the Box gateway target for it`
  );
}

/** The names of the HTTP targets of `gateway`. */
function httpTargetsOf(gateway: Pick<AgentCoreGateway, "targets">): string[] {
  return gateway.targets.filter(isHttpTarget).map(({ name }) => name);
}

/**
 * Whether each target of `gateway` is an HTTP target, so a boxed agent has nothing to call through
 * an MCP route to it. A gateway with no target yet is not: none of its POSTs would be refused, and
 * it keeps the route for the MCP targets it may take.
 */
export function isHttpOnlyGateway(gateway: Pick<AgentCoreGateway, "targets">): boolean {
  return gateway.targets.length > 0 && httpTargetsOf(gateway).length === gateway.targets.length;
}

const HTTP_UNSUPPORTED = "a boxed agent on AgentCore Runtime cannot call HTTP targets yet";

/**
 * What a command tells the user about a gateway with HTTP targets in a Box project; undefined for a
 * gateway with another {@link unroutedReason}, which {@link gatewayNotices} gives, or with no HTTP
 * target.
 */
export function httpTargetsNotice(
  gateway: Pick<AgentCoreGateway, "name" | "targets" | "boundRuntime" | "authorizerType">,
): string | undefined {
  const reason = unroutedReason(gateway);
  if (reason === "bound" || reason === "custom-jwt") return undefined;
  const http = httpTargetsOf(gateway);
  if (http.length === 0) return undefined;
  const targets = `${http.length > 1 ? "targets" : "target"} ${gatewayList(http)}`;
  const route =
    "box routes a gateway of the project as an MCP server, and refuses each POST to it that is " +
    "not an MCP message";
  return reason === "http-only"
    ? `the gateway '${gateway.name}' has only the HTTP ${targets}, so build adds no route to it: ` +
        `${route}. ${capitalized(HTTP_UNSUPPORTED)}`
    : `a boxed agent on AgentCore Runtime can call the MCP tools of the gateway '${gateway.name}', ` +
        `but cannot POST to its HTTP ${targets}: ${route}. HTTP targets are not supported yet`;
}

/**
 * The notices that a command which writes `gateway` gives in a Box project with a boxed runtime that
 * is not `PRIVATE_VPC`: for a `CUSTOM_JWT` gateway, or one with HTTP targets. None for a Box gateway.
 */
export function gatewayNotices(
  gateway: Pick<AgentCoreGateway, "name" | "targets" | "boundRuntime" | "authorizerType">,
): string[] {
  const reason = unroutedReason(gateway);
  if (reason === "bound") return [];
  if (reason === "custom-jwt") {
    return [customJwtGatewayNotice(gateway.name, isHttpOnlyGateway(gateway))];
  }
  const notice = httpTargetsNotice(gateway);
  return notice ? [notice] : [];
}

function capitalized(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** The `@box/agentcore` inputs that carry the URL and the host of `gateway` on the Runtime. */
export function projectGatewayInputs(gateway: Pick<BoxProjectGateway, "name">): {
  readonly url: string;
  readonly host: string;
} {
  return { url: `gateways.${gateway.name}.url`, host: `gateways.${gateway.name}.host` };
}
