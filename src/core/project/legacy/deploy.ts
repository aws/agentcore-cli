import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { runInheritedProcess, type InheritedProcessRunner } from "../../../io";

export const V0_CLI_PACKAGE = "@aws/agentcore@0";

export type V0DeployInput = {
  projectRoot: string;
  target: string;
  yes: boolean;
  json: boolean;
};

/** Injectable boundary used by direct deploy and harness dev. */
export type V0DeployRunner = (input: V0DeployInput) => Promise<number>;

// v0 strips unknown target settings on parse. Read the selected raw entry before
// handing deployment to the compatibility CLI so it cannot discard the user's choice.
export async function readV0DeployTarget(
  input: V0DeployInput,
): Promise<Record<string, unknown> | undefined> {
  const path = join(input.projectRoot, "agentcore", "aws-targets.json");
  if (!existsSync(path)) return undefined;
  const raw: unknown = JSON.parse(await readFile(path, "utf8"));
  if (!Array.isArray(raw)) return undefined;
  for (const entry of raw) {
    const target = z.looseObject({ name: z.string() }).safeParse(entry).data;
    if (target?.name === input.target) return target;
  }
  return undefined;
}

/** Run the final v0 deploy implementation with full ownership of the terminal. */
export async function executeV0Deploy(
  input: V0DeployInput,
  runner: InheritedProcessRunner = runInheritedProcess,
): Promise<number> {
  // v0 has no --region flag -- it resolves region per target from
  // aws-targets.json, falling back to AWS_REGION/AWS_DEFAULT_REGION or the AWS
  // config file. Don't forward one: process.env below already carries through
  // whatever AWS_REGION the user has set, and forcing a different value here
  // would outrank v0's own (more correct) profile-aware fallback.
  const args = [
    "npx",
    "--yes",
    V0_CLI_PACKAGE,
    "deploy",
    "--target",
    input.target,
    ...(input.yes ? ["--yes"] : []),
    ...(input.json ? ["--json"] : []),
  ];
  return runner(args, {
    cwd: input.projectRoot,
    env: {
      ...process.env,
      AGENTCORE_SKIP_CONFLICT_CHECK: "1",
    },
  });
}

export const runV0Deploy: V0DeployRunner = (input) => executeV0Deploy(input);
