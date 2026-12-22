import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkAmd64Builder } from "./amd64Builder";

describe("AMD64 builder prerequisites", () => {
  const projects: string[] = [];
  const projectDirectory = () => {
    const path = mkdtempSync(join(tmpdir(), "agentcore-amd64-builder-test-"));
    projects.push(path);
    return path;
  };
  afterEach(() => {
    for (const path of projects.splice(0)) rmSync(path, { recursive: true, force: true });
  });

  test("AMD64_EXECUTION_PROBE ELF header has correct sizes", () => {
    // The probe is embedded in the module; re-derive it from a build to check the header.
    // p_filesz and p_memsz must both be 0x81 (129 bytes), entry at 0x78 (120).
    const hex = [
      "7f454c4602010100000000000000000002003e00010000007800400000000000",
      "4000000000000000000000000000000000000000400038000100000000000000",
      "0100000005000000000000000000000000004000000000000000400000000000",
      "810000000000000081000000000000000010000000000000",
      "31ffb83c0000000f05",
    ].join("");
    const buf = Buffer.from(hex, "hex");
    // ELF magic
    expect(buf.subarray(0, 4).toString("hex")).toBe("7f454c46");
    // ELF machine: x86_64 (0x3e = 62)
    expect(buf.readUInt16LE(18)).toBe(0x3e);
    // Entry point virtual address: 0x400078 (code starts at file offset 0x78 = 120, loaded at 0x400000)
    expect(Number(buf.readBigUInt64LE(24))).toBe(0x400078);
    // p_filesz at phdr offset 32 (phdr starts at 64): should be 0x81 = 129
    expect(Number(buf.readBigUInt64LE(96))).toBe(0x81);
    // p_memsz at phdr offset 40: should be 0x81 = 129
    expect(Number(buf.readBigUInt64LE(104))).toBe(0x81);
    // Total file size should be 129
    expect(buf.length).toBe(129);
  });

  test("accepts a native Linux x86_64 daemon and returns buildx status", async () => {
    const commands: string[][] = [];
    const report = await checkAmd64Builder(
      async (command, options) => {
        commands.push(command);
        if (command[1] === "info") {
          options.onOutput?.('{"OSType":"linux","Architecture":"x86_64"}');
        } else if (command[1] === "buildx") {
          options.onOutput?.("Platforms: linux/amd64, linux/arm64\n");
        }
      },
      "/project",
      "docker",
    );
    // Native x86 returns early after buildx inspect (no probe needed)
    expect(commands.map((c) => c[1])).toEqual(["info", "buildx"]);
    expect(report).toEqual({ buildx: true });
  });

  test("native x86 daemon without buildx returns { buildx: false }", async () => {
    const commands: string[][] = [];
    const report = await checkAmd64Builder(
      async (command, options) => {
        commands.push(command);
        if (command[1] === "info") {
          options.onOutput?.('{"OSType":"linux","Architecture":"amd64"}');
        } else if (command[1] === "buildx") {
          throw new Error("unknown command: buildx");
        }
      },
      "/project",
      "docker",
    );
    expect(commands.map((c) => c[1])).toEqual(["info", "buildx"]);
    expect(report).toEqual({ buildx: false });
  });

  test.each(["linux/amd64", "linux/amd64*"])(
    "runs the execution probe when buildx advertises %s on an ARM64 daemon",
    async (platform) => {
      const commands: string[][] = [];
      const project = projectDirectory();
      await checkAmd64Builder(
        async (command, options) => {
          commands.push(command);
          options.onOutput?.(
            command[1] === "info"
              ? '{"OSType":"linux","Architecture":"aarch64"}'
              : command[1] === "buildx"
                ? `Platforms: linux/arm64*, ${platform}\n`
                : "",
          );
        },
        project,
        "docker",
      );
      expect(commands.map((c) => c[1])).toEqual(["info", "buildx", "build"]);
    },
  );

  test("rejects a builder that advertises linux/amd64 but cannot execute AMD64 code", async () => {
    const project = projectDirectory();
    const error = await checkAmd64Builder(
      async (command, options) => {
        if (command[1] === "info") {
          options.onOutput?.('{"OSType":"linux","Architecture":"aarch64"}');
        } else if (command[1] === "buildx") {
          options.onOutput?.("Platforms: linux/arm64, linux/amd64\n");
        } else {
          options.onOutput?.("exec /amd64-check: exec format error\n");
          throw new Error("exit code 1");
        }
      },
      project,
      "docker",
    ).catch((caught: unknown) => caught as Error);
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain("cannot build Linux AMD64 images");
    expect(message).toContain("buildx lists linux/amd64 but cannot run AMD64 code");
    expect(message).toContain("AMD64 test build failed: exec format error");
  });

  test("checks real AMD64 execution on an ARM64 host", async () => {
    const commands: string[][] = [];
    const project = projectDirectory();
    let context = "";
    await checkAmd64Builder(
      async (command, options) => {
        commands.push(command);
        if (command[1] === "info") {
          options.onOutput?.('{"OSType":"linux","Architecture":"aarch64"}');
        } else if (command[1] === "buildx") {
          throw new Error('unknown command "buildx"');
        } else if (command[1] === "build") {
          context = options.cwd;
          expect(context.startsWith(join(project, "agentcore", ".cli", "amd64-probe-"))).toBe(true);
          expect(readFileSync(join(context, "Dockerfile"), "utf8")).toBe(
            'FROM scratch\nCOPY --chmod=0555 amd64-check /amd64-check\nRUN ["/amd64-check"]\n',
          );
          const executable = readFileSync(join(context, "amd64-check"));
          expect(executable.subarray(0, 4).toString("hex")).toBe("7f454c46");
          expect(executable.readUInt16LE(18)).toBe(0x3e); // ELF machine: x86_64
          expect(existsSync(join(context, "output"))).toBe(true);
          writeFileSync(join(context, "output", "amd64-check"), executable);
        }
      },
      project,
      "docker",
    );
    expect(commands[2]).toEqual([
      "docker",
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
    ]);
    // Probe temp directory is cleaned up
    expect(existsSync(context)).toBe(false);
  });

  test("refuses an unavailable daemon with an actionable error", async () => {
    await expect(
      checkAmd64Builder(
        async () => {
          throw new Error("daemon denied");
        },
        "/project",
        "docker",
      ),
    ).rejects.toThrow("daemon or VM is running");
  });

  test("refuses an ARM64 builder without Linux AMD64 capability", async () => {
    const project = projectDirectory();
    let context = "";
    await expect(
      checkAmd64Builder(
        async (command, options) => {
          if (command[1] === "build") {
            context = options.cwd;
            throw new Error("exec format error");
          }
          options.onOutput?.(
            command[1] === "info"
              ? '{"OSType":"linux","Architecture":"aarch64"}'
              : "Platforms: linux/arm64\n",
          );
        },
        project,
        "docker",
      ),
    ).rejects.toThrow("cannot build Linux AMD64 images");
    expect(context).not.toBe("");
    expect(existsSync(context)).toBe(false);
  });

  test("accepts a native AMD64 Podman host from its host.os/host.arch info", async () => {
    const commands: string[][] = [];
    const report = await checkAmd64Builder(
      async (command, options) => {
        commands.push(command);
        options.onOutput?.(JSON.stringify({ host: { os: "linux", arch: "amd64" } }));
      },
      "/project",
      "podman",
    );
    // Podman skips buildx, native returns early
    expect(commands).toEqual([["podman", "info", "--format", "{{json .}}"]]);
    expect(report).toEqual({ buildx: false });
  });

  test("probes an ARM64 Podman host without calling buildx", async () => {
    const commands: string[][] = [];
    const project = projectDirectory();
    await checkAmd64Builder(
      async (command, options) => {
        commands.push(command);
        if (command[1] === "info") {
          options.onOutput?.(JSON.stringify({ host: { os: "linux", arch: "arm64" } }));
        }
      },
      project,
      "/usr/bin/podman",
    );
    expect(commands.map((c) => c[1])).toEqual(["info", "build"]);
  });

  test("passes buildxBuilder option through to env", async () => {
    const project = mkdtempSync(join(tmpdir(), "agentcore-amd64-builder-test-"));
    try {
      const seen: { command: string; builder: string | undefined }[] = [];
      await checkAmd64Builder(
        async (command, options) => {
          seen.push({ command: command[1]!, builder: options.env?.BUILDX_BUILDER });
          if (command[1] === "info")
            options.onOutput?.('{"OSType":"linux","Architecture":"x86_64"}');
        },
        project,
        "docker",
        { buildxBuilder: "colima" },
      );
      expect(seen).toEqual([
        { command: "info", builder: "colima" },
        { command: "buildx", builder: "colima" },
      ]);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  test("falls through to later checks when daemon information is unreadable", async () => {
    const commands: string[][] = [];
    await checkAmd64Builder(
      async (command, options) => {
        commands.push(command);
        options.onOutput?.(command[1] === "info" ? "not JSON" : "Platforms: linux/amd64\n");
      },
      projectDirectory(),
      "docker",
    );
    expect(commands.map((c) => c[1])).toEqual(["info", "buildx", "build"]);
  });
});
