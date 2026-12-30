import { join, posix } from "node:path";
import type { Project } from "../../../handlers/project/types";
import type { BoxNetwork } from "../boxNetwork";
import { BOX_CODEZIP_DIST, runtimeRunsInBox } from "../templates/boxProfile";
import { BOX_BINARIES, type BoxLinuxBuild } from "./boxRelease";
import { copiedTree, type FolderEntry } from "../syncFolder";
import { stagedRuntimeProfiles, writeStagedRuntime } from "./boxStaging";

/** The `.gitignore` staged into `.box-dist/`: build and deploy rewrite the folder every time. */
export const BOX_DIST_GITIGNORE =
  "# Written by agentcore build and deploy, which rewrite this folder.\n*\n";

/**
 * Stages box into each CodeZip runtime that runs in a box ({@link runtimeRunsInBox}),
 * so the zip carries it: `<codeLocation>/.box-dist/` gets box, its helpers, its
 * packs, and what the runtime profile writer writes from the runtime's Box network
 * model (the Runtime profile and a byte copy of each policy file it names).
 * `.box/<name>/aws/` gets only what the writer writes, for people to read. Each
 * build and deploy writes only the files that differ, and removes the others. `box` is
 * asked for only when a runtime needs it. Returns the names of the runtimes it staged.
 */
export async function stageBoxCodeZip(
  project: Project,
  networks: readonly BoxNetwork[],
  box: () => Promise<BoxLinuxBuild>,
): Promise<string[]> {
  const runtimes = project.spec.runtimes.filter(
    (runtime) => runtime.build === "CodeZip" && runtimeRunsInBox(project.spec, runtime),
  );
  if (runtimes.length === 0) return [];
  const staged = runtimes.map((runtime) => ({
    runtime: runtime.name,
    dist: posix.join(runtime.codeLocation, BOX_CODEZIP_DIST),
    // A CodeZip deploy reads the deployed resources, its Python and its code path through the
    // @box/agentcore and @box/agentcore-codezip packs.
    kind: "codezip" as const,
  }));
  const writeProfile = stagedRuntimeProfiles(project, networks, staged);
  // Every runtime ships the pinned box, which downloads once.
  const build = await box();

  const base = new Map<string, FolderEntry>([
    [".gitignore", { kind: "file", bytes: BOX_DIST_GITIGNORE }],
  ]);
  for (const binary of BOX_BINARIES) {
    base.set(binary, { kind: "copy", from: join(build.binaries, binary), mode: 0o755 });
  }
  for (const [path, entry] of copiedTree(build.resources, "resources")) base.set(path, entry);

  for (const stage of staged) {
    writeStagedRuntime(project.rootPath, stage, writeProfile(stage), base);
  }
  return runtimes.map((runtime) => runtime.name);
}
