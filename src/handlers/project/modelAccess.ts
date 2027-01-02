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

/**
 * The Bedrock model a runtime's code calls, when agentcore.json records one. It records the
 * model id of a Box runtime and of a LiteLLM runtime only; the model of any other runtime lives
 * in its code, which the user may have changed, so nothing is claimed about it.
 */
function recordedBedrockModelId(runtime: RuntimeModel): string | undefined {
  if (runtime.modelProvider === "Bedrock") return runtime.modelId;
  if (runtime.modelProvider === "LiteLLM" && runtime.modelId?.startsWith(LITELLM_BEDROCK_ROUTE)) {
    return runtime.modelId.slice(LITELLM_BEDROCK_ROUTE.length);
  }
  return undefined;
}

/**
 * A runtime create has just scaffolded, with the model id its code renders filled in where
 * agentcore.json leaves it out. Only valid straight after the scaffold, while the code still
 * calls what the template rendered.
 */
function withScaffoldedModelId(
  runtime: RuntimeModel,
  input: Pick<ScaffoldRuntimeInput, "modelId">,
): RuntimeModel {
  if (runtime.modelProvider !== "Bedrock" || runtime.modelId !== undefined) return runtime;
  return { ...runtime, modelId: input.modelId ?? DEFAULT_MODEL_IDS.Bedrock };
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
  return bedrockModelAccessWarnings(
    models,
    runtimes.map((runtime) => withScaffoldedModelId(runtime, scaffolded)),
    region,
  );
}

/**
 * One warning for each runtime whose Bedrock model the active credentials have no access to in
 * `region`, so the user hears it before the agent's first invoke fails. Never rejects and never takes longer than the timeout: no credentials,
 * no network, no permission to ask and a model id Bedrock does not know all mean no warning.
 */
export async function bedrockModelAccessWarnings(
  models: CoreBedrockModelClient,
  runtimes: readonly RuntimeModel[],
  region: string,
  timeoutMs = MODEL_ACCESS_TIMEOUT_MS,
): Promise<string[]> {
  const signal = AbortSignal.timeout(timeoutMs);
  const timedOut = new Promise<never>((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  timedOut.catch(() => {});

  const warnings = await Promise.all(
    runtimes.map(async (runtime) => {
      const modelId = recordedBedrockModelId(runtime);
      if (modelId === undefined) return undefined;
      // Only the region: --endpoint-url names an AgentCore endpoint, and the agent calls the
      // model with the default credential chain, which is what the check has to match.
      const hasAccess = await Promise.race([
        models.hasModelAccess(modelId, { region }, signal),
        timedOut,
      ]).catch(() => true);
      if (hasAccess) return undefined;
      return (
        `Amazon Bedrock reports that the active AWS credentials have no access to the model ` +
        `'${modelId}' in ${region}, so runtime '${runtime.name}' may fail when it calls it. ` +
        `Get access to the model, or change the model the code in ${runtime.codeLocation} calls.`
      );
    }),
  );
  return warnings.filter((warning) => warning !== undefined);
}
