import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { ProjectStateError } from "../../errors/errors";
import type { ProjectSpec } from "../../projectSchemas/project";
import { BMA_POLICY_FILE, BMA_TEMPLATE_NAME } from "../../handlers/project/bma";

const EARLIER_BMA_ACTION = '"bedrock-mantle:';

async function readPolicy(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export async function assertBmaTemplateCurrent(rootPath: string, spec: ProjectSpec): Promise<void> {
  const earlier: { name: string; codeLocation: string }[] = [];
  for (const runtime of spec.runtimes) {
    if (runtime.bedrockManagedAgents !== true) continue;
    const policy = await readPolicy(resolve(rootPath, runtime.codeLocation, BMA_POLICY_FILE));
    if (policy?.includes(EARLIER_BMA_ACTION)) earlier.push(runtime);
  }
  if (earlier.length === 0) return;
  const listed = earlier
    .map(({ name, codeLocation }) => `'${name}' (${codeLocation}/${BMA_POLICY_FILE})`)
    .join(", ");
  throw new ProjectStateError(
    `Runtime ${listed} of project '${spec.name}' comes from an earlier Bedrock Managed Agents ` +
      `template that uses the bedrock-mantle endpoint. This CLI deploys a session role that trusts ` +
      `only bedrock.amazonaws.com, so after the deploy every session of the earlier client fails, ` +
      `also a session that already exists. To update the project, run 'agentcore create --name ` +
      `BmaTemplate --template ${BMA_TEMPLATE_NAME} --skip-install --skip-git' outside this project, ` +
      `copy client.py, pyproject.toml, ${BMA_POLICY_FILE} and lifecycle/server.py from ` +
      `BmaTemplate/app/agent/ to the code directory of the runtime, and deploy again. ` +
      `BmaTemplate/app/agent/README.md has the steps in "Update a project from an earlier template".`,
  );
}
