/**
 * Checks that the local container builder can produce Linux AMD64 images before a
 * ContainerLocal deploy of an X86_64 runtime. The check mirrors arm64Builder.ts
 * but targets linux/amd64.
 *
 * In order:
 *  1. `<builder> info`: a native linux/amd64 daemon builds AMD64 directly, and
 *     the check passes. Docker and Finch report OSType/Architecture; Podman
 *     reports host.os/host.arch.
 *  2. `<builder> buildx inspect`: read for the active builder's platforms.
 *  3. An execution probe: build a scratch image whose only step runs a tiny
 *     AMD64 program. This proves the builder can actually execute x86_64 code.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { ProjectStateError } from "../../../../errors";
import type { ProcessRunner } from "../../../../io";

const REMEDIATION =
  "Use an x86_64 machine or CI runner, or enable AMD64 emulation for your builder " +
  "(for Docker: enable buildx and install QEMU binfmt handlers, e.g. " +
  "'docker run --privileged --rm tonistiigi/binfmt --install amd64'). " +
  "Alternatively, use build: Container for server-side builds. " +
  "Set CDK_DOCKER to choose a different Docker-compatible builder.";

// The probe program: a 129-byte static Linux ELF64 executable for x86_64 with a
// single read/execute segment. Its three instructions:
//   xor %edi, %edi; mov $60, %eax; syscall
// make the Linux exit(0) syscall. It needs no shell, libraries, or base image.
const AMD64_EXECUTION_PROBE = Buffer.from(
  [
    "7f454c4602010100000000000000000002003e00010000007800400000000000",
    "4000000000000000000000000000000000000000400038000100000000000000",
    "0100000005000000000000000000000000004000000000000000400000000000",
    "810000000000000081000000000000000010000000000000",
    "31ffb83c0000000f05",
  ].join(""),
  "hex",
);

async function probeAmd64Execution(
  runner: ProcessRunner,
  cwd: string,
  executable: string,
  env: NodeJS.ProcessEnv | undefined,
): Promise<void> {
  const parent = join(cwd, "agentcore", ".cli");
  mkdirSync(parent, { recursive: true });
  const context = mkdtempSync(join(parent, "amd64-probe-"));
  let output = "";
  try {
    mkdirSync(join(context, "output"));
    writeFileSync(join(context, "amd64-check"), AMD64_EXECUTION_PROBE);
    writeFileSync(
      join(context, "Dockerfile"),
      'FROM scratch\nCOPY --chmod=0555 amd64-check /amd64-check\nRUN ["/amd64-check"]\n',
    );
    await runner(
      [
        executable,
        "build",
        "--platform",
        "linux/amd64",
        "--network",
        "none",
        "--no-cache",
        "--output",
        "type=local,dest=output",
        "--file",
        "Dockerfile",
        ".",
      ],
      {
        cwd: context,
        ...(env && { env }),
        signal: AbortSignal.timeout(60_000),
        onOutput: (chunk) => {
          output += chunk;
        },
      },
    );
  } catch (error) {
    throw Object.assign(error instanceof Error ? error : new Error(String(error)), { output });
  } finally {
    rmSync(context, { recursive: true, force: true });
  }
}

const QUERY_TIMEOUT_MS = 30_000;

async function capture(
  runner: ProcessRunner,
  command: string[],
  cwd: string,
  env?: NodeJS.ProcessEnv,
): Promise<string> {
  let output = "";
  await runner(command, {
    cwd,
    ...(env && { env }),
    signal: AbortSignal.timeout(QUERY_TIMEOUT_MS),
    onOutput: (chunk) => {
      output += chunk;
    },
  });
  return output;
}

type Daemon = { os: string; arch: string };

function parseDaemon(info: string): Daemon | undefined {
  for (const candidate of [info.trim(), ...info.trim().split(/\r?\n/).reverse()]) {
    let value: unknown;
    try {
      value = JSON.parse(candidate);
    } catch {
      continue;
    }
    if (typeof value !== "object" || value === null) continue;
    const record = value as Record<string, unknown>;
    if (typeof record.OSType === "string" && typeof record.Architecture === "string") {
      return { os: record.OSType, arch: record.Architecture };
    }
    const host = record.host as Record<string, unknown> | undefined;
    if (typeof host?.os === "string" && typeof host.arch === "string") {
      return { os: host.os, arch: host.arch };
    }
  }
  return undefined;
}

function probeFailureReason(error: unknown): string {
  const output = (error as { output?: string }).output ?? "";
  if (/exec format error/i.test(output)) return "exec format error";
  const last = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .pop();
  const reason = last ?? (error instanceof Error ? error.message : String(error));
  return reason.length > 200 ? `${reason.slice(0, 200)}…` : reason;
}

export type Amd64BuilderCheckOptions = {
  buildxBuilder?: string;
};

export type Amd64BuilderReport = { buildx: boolean };

/**
 * Throws a {@link ProjectStateError} unless `executable` can build Linux AMD64 images.
 * Returns whether buildx is present so the caller can decide `--load`.
 */
export async function checkAmd64Builder(
  runner: ProcessRunner,
  cwd: string,
  executable: string,
  options: Amd64BuilderCheckOptions = {},
): Promise<Amd64BuilderReport> {
  const env = options.buildxBuilder
    ? { ...process.env, BUILDX_BUILDER: options.buildxBuilder }
    : undefined;
  let info: string;
  try {
    info = await capture(runner, [executable, "info", "--format", "{{json .}}"], cwd, env);
  } catch {
    throw new ProjectStateError(
      `Cannot access the container builder '${executable}'. Check that it is installed and ` +
        "its daemon or VM is running. Set CDK_DOCKER to choose a different Docker-compatible builder.",
    );
  }
  const daemon = parseDaemon(info);

  let platforms: string[] = [];
  if (!basename(executable).startsWith("podman")) {
    try {
      const output = await capture(runner, [executable, "buildx", "inspect"], cwd, env);
      platforms = [...output.matchAll(/^\s*Platforms:\s*(.+)$/gm)].flatMap((match) =>
        match[1]!.split(",").map((platform) => platform.trim().replace(/\*$/, "")),
      );
    } catch {
      // Finch and others need not implement buildx; the probe below decides.
    }
  }
  const buildx = platforms.length > 0;

  if (daemon?.os === "linux" && ["x86_64", "amd64"].includes(daemon.arch)) return { buildx };

  const listsAmd64 = platforms.includes("linux/amd64");

  try {
    await probeAmd64Execution(runner, cwd, executable, env);
  } catch (error) {
    const found = [
      daemon ? `daemon ${daemon.os}/${daemon.arch}` : "daemon architecture unknown",
      listsAmd64
        ? "buildx lists linux/amd64 but cannot run AMD64 code"
        : "buildx does not list linux/amd64",
      `AMD64 test build failed: ${probeFailureReason(error)}`,
    ].join("; ");
    throw new ProjectStateError(
      `The container builder '${executable}' cannot build Linux AMD64 images, which ` +
        `ContainerLocal with X86_64 architecture requires. Found: ${found}. ${REMEDIATION}`,
      { cause: error },
    );
  }
  return { buildx };
}
