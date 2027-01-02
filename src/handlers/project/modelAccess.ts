import { DEFAULT_MODEL_IDS, type ProjectRuntime } from "../../projectSchemas/runtime";
import type { CoreBedrockModelClient, ScaffoldRuntimeInput } from "./types";

/** LiteLLM routes a model id with this prefix to Amazon Bedrock. */
const LITELLM_BEDROCK_ROUTE = "bedrock/";

/**
 * How long create and dev wait for Bedrock's answer. Credential resolution alone can take
 * seconds on a machine with no credentials, and the answer only ever adds a warning.
 */
const MODEL_ACCESS_TIMEOUT_MS = 3_000;

type RuntimeModel = Pick<ProjectRuntime, "name" | "codeLocation" | "modelProvider" | "modelId">;

/** A runtime's Bedrock model, and whether agentcore.json records it or only the code holds it. */
type ModelToCheck = { runtime: RuntimeModel; modelId: string; recorded: boolean };

/**
 * The Bedrock model a runtime's code calls, when agentcore.json records one. It records the
 * model id of a Box runtime and of a LiteLLM runtime only; the model of any other runtime lives
 * in its code, which the user may have changed, so nothing is claimed about it.
 */
function recordedBedrockModel(runtime: RuntimeModel): ModelToCheck | undefined {
  if (runtime.modelId === undefined) return undefined;
  if (runtime.modelProvider === "Bedrock") {
    return { runtime, modelId: runtime.modelId, recorded: true };
  }
  if (runtime.modelProvider === "LiteLLM" && runtime.modelId.startsWith(LITELLM_BEDROCK_ROUTE)) {
    const modelId = runtime.modelId.slice(LITELLM_BEDROCK_ROUTE.length);
    return { runtime, modelId, recorded: true };
  }
  return undefined;
}

/**
 * The Bedrock model of a runtime create has just scaffolded: the recorded one, else the one the
 * template rendered into its code. Only valid straight after the scaffold, while the code still
 * calls what the template rendered.
 */
function scaffoldedBedrockModel(
  runtime: RuntimeModel,
  input: Pick<ScaffoldRuntimeInput, "modelId">,
): ModelToCheck | undefined {
  const recorded = recordedBedrockModel(runtime);
  if (recorded !== undefined || runtime.modelProvider !== "Bedrock") return recorded;
  return { runtime, modelId: input.modelId ?? DEFAULT_MODEL_IDS.Bedrock, recorded: false };
}

/**
 * The model access warnings for the runtimes create has just scaffolded from `scaffolded`.
 * Shared by the CLI and the interactive wizard. Empty when create scaffolded no runtime.
 */
export async function scaffoldedModelAccessWarnings(
  models: CoreBedrockModelClient,
  runtimes: readonly RuntimeModel[],
  scaffolded: Pick<ScaffoldRuntimeInput, "modelId"> | undefined,
  region: string,
): Promise<string[]> {
  if (scaffolded === undefined) return [];
  return warningsFor(
    models,
    runtimes.map((runtime) => scaffoldedBedrockModel(runtime, scaffolded)),
    region,
  );
}

/**
 * One warning for each runtime whose recorded Bedrock model the active credentials have no
 * access to in `region`, so the user hears it before the agent's first invoke fails.
 */
export async function bedrockModelAccessWarnings(
  models: CoreBedrockModelClient,
  runtimes: readonly RuntimeModel[],
  region: string,
  timeoutMs = MODEL_ACCESS_TIMEOUT_MS,
): Promise<string[]> {
  return warningsFor(models, runtimes.map(recordedBedrockModel), region, timeoutMs);
}

/**
 * Never rejects and never takes longer than the timeout: no credentials, no network, no
 * permission to ask and a model id Bedrock does not know all mean no warning.
 */
async function warningsFor(
  models: CoreBedrockModelClient,
  checks: readonly (ModelToCheck | undefined)[],
  region: string,
  timeoutMs = MODEL_ACCESS_TIMEOUT_MS,
): Promise<string[]> {
  const signal = AbortSignal.timeout(timeoutMs);
  const timedOut = new Promise<never>((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  timedOut.catch(() => {});

  const warnings = await Promise.all(
    checks.map(async (check) => {
      if (check === undefined) return undefined;
      const { runtime, modelId, recorded } = check;
      // Only the region: --endpoint-url names an AgentCore endpoint, and the agent calls the
      // model with the default credential chain, which is what the check has to match.
      const hasAccess = await Promise.race([
        models.hasModelAccess(modelId, { region }, signal),
        timedOut,
      ]).catch(() => true);
      if (hasAccess) return undefined;
      // A Box gateway lets the agent call only the recorded model, so changing the code alone
      // would trade this failure for a denied request.
      const where = recorded
        ? `the model the code in ${runtime.codeLocation} calls and the modelId of runtime ` +
          `'${runtime.name}' in agentcore/agentcore.json`
        : `the model the code in ${runtime.codeLocation} calls`;
      return (
        `Amazon Bedrock reports that the active AWS credentials have no access to the model ` +
        `'${modelId}' in ${region}, so runtime '${runtime.name}' may fail when it calls it. ` +
        `Get access to the model, or change ${where}.`
      );
    }),
  );
  return warnings.filter((warning) => warning !== undefined);
}
