import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { atomicWrite, type ReadWriteJson } from "../../../../io";
import {
  AwsDeploymentTargetsSchema,
  type AwsDeploymentTarget,
} from "../../../../projectSchemas/aws-targets";
import type { AssetSource } from "../../source";

// The two stock entry points shipped since CLI v1.0. Customized CDK apps retain their
// own entry point; the assembly check reports any target setting they did not apply.
const V1_ENTRY_POINTS = new Set([
  "eb1373cab97d55eea9e668d587206f05ecfdd987f2bc20607a17704c01cc06fb",
  "0432c9e9d5561a79e8225a691f76852fd36bd03fc9788b437368da65219e6c45",
]);

export async function prepareTargetSettings(
  root: string,
  json: ReadWriteJson,
  assets: AssetSource,
): Promise<AwsDeploymentTarget[]> {
  const directory = join(root, "agentcore");
  const path = join(directory, "aws-targets.json");
  if (!existsSync(path)) return [];
  const targets = (await json.read(path, AwsDeploymentTargetsSchema)).filter(
    (target) => target.stackName || target.bootstrapQualifier,
  );
  const bin = join(directory, "cdk", "bin", "cdk.ts");
  if (!targets.length || !existsSync(bin)) return targets;
  const source = await readFile(bin, "utf8");
  const digest = createHash("sha256").update(source.replaceAll("\r\n", "\n")).digest("hex");
  if (V1_ENTRY_POINTS.has(digest)) {
    const mode = (await stat(bin)).mode;
    await atomicWrite(bin, await assets.read("cdk/bin/cdk.ts"), { mode });
  }
  return targets;
}
