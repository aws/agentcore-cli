import { describe, expect, test } from "bun:test";
import {
  buildCommandTree,
  checkInvocation,
  type CommandEntry,
  extractInvocations,
  invocationsInLine,
  renderMarkdown,
  shellCommands,
} from "./check-skill-drift";

const entry = (name: string, params: string[], members: CommandEntry[] = []): CommandEntry => ({
  name,
  params: params.map((param) => ({ name: param })),
  members,
});

// A slice of the real command tree, shaped like generate-command-reference.mjs reads it.
const tree = buildCommandTree(
  entry(
    "agentcore",
    ["--region <region>", "--debug", "--json", "-V, --version"],
    [
      entry("agentcore create", ["--name <name>", "--skip-install"]),
      entry("agentcore deploy", ["--target <target>", "-y, --yes"]),
      entry("agentcore config", ["key", "value"]),
      entry(
        "agentcore add",
        [],
        [
          entry(
            "agentcore add credentials",
            [],
            [
              entry("agentcore add credentials api-key", ["--name <name>", "--api-key <key>"]),
              entry(
                "agentcore add credentials payment",
                [],
                [entry("agentcore add credentials payment stripe", ["--name <name>"])],
              ),
            ],
          ),
        ],
      ),
      entry("agentcore traces", [], [entry("agentcore traces runtime", ["--since <duration>"])]),
    ],
  ),
);

const check = (command: string) =>
  invocationsInLine(command).flatMap((tokens) =>
    checkInvocation(tree, { file: "SKILL.md", line: 1, text: command, tokens }),
  );

describe("shellCommands", () => {
  test("keeps quoted arguments together, splits on operators outside quotes, stops at a comment", () => {
    expect(
      shellCommands(`agentcore invoke --payload '{"a": "b;c|d"}' && agentcore status # hi`),
    ).toEqual([
      ["agentcore", "invoke", "--payload", '{"a": "b;c|d"}'],
      ["agentcore", "status"],
    ]);
    expect(shellCommands("agentcore deploy & agentcore status")).toEqual([
      ["agentcore", "deploy"],
      ["agentcore", "status"],
    ]);
  });
});

describe("invocationsInLine", () => {
  test("finds each command in a list or pipeline", () => {
    expect(
      invocationsInLine("cd app && agentcore deploy --yes | tee out; agentcore status"),
    ).toEqual([["deploy", "--yes"], ["status"]]);
  });

  test("handles prompts, env assignments, command substitution and npx", () => {
    expect(invocationsInLine("$ AWS_REGION=us-west-2 agentcore deploy")).toEqual([["deploy"]]);
    expect(invocationsInLine("ARN=$(agentcore status --json)")).toEqual([["status", "--json"]]);
    expect(invocationsInLine("npx -y @aws/agentcore@latest create --name A")).toEqual([
      ["create", "--name", "A"],
    ]);
  });

  test("sees through shell keywords, package runners and binary paths", () => {
    expect(invocationsInLine("if agentcore status --json; then echo ok; fi")).toEqual([
      ["status", "--json"],
    ]);
    expect(invocationsInLine("time env FOO=1 agentcore deploy")).toEqual([["deploy"]]);
    expect(invocationsInLine("npx --package @aws/agentcore agentcore deploy")).toEqual([
      ["deploy"],
    ]);
    expect(invocationsInLine("npm exec -- @aws/agentcore status")).toEqual([["status"]]);
    expect(invocationsInLine("./node_modules/.bin/agentcore status")).toEqual([["status"]]);
  });

  test("ignores other tools that contain the word", () => {
    expect(invocationsInLine("aws bedrock-agentcore list-agent-runtimes")).toEqual([]);
    expect(invocationsInLine("npm install -g @aws/agentcore")).toEqual([]);
  });
});

describe("extractInvocations", () => {
  test("reads shell fences and inline code, skips other languages, joins continuations", () => {
    const markdown = [
      "Run `agentcore deploy --target prod` to ship.",
      "```bash",
      "agentcore create \\",
      "  --name MyProject",
      "```",
      "```python",
      'subprocess.run("agentcore deploy --bogus")',
      "```",
      "```",
      "agentcore status",
      "```",
    ].join("\n");
    expect(
      extractInvocations("SKILL.md", markdown).map(({ line, tokens }) => ({ line, tokens })),
    ).toEqual([
      { line: 1, tokens: ["deploy", "--target", "prod"] },
      { line: 3, tokens: ["create", "--name", "MyProject"] },
      { line: 10, tokens: ["status"] },
    ]);
  });
});

describe("negated mentions", () => {
  test("skips inline mentions that say the command is gone, but not runnable ones", () => {
    const markdown = [
      "There is no `agentcore validate` in v1.",
      "The old `agentcore fetch access` command is absent. Run `agentcore deplyo` next.",
      "For v0 users: run `agentcore create --output-dir x` after migrating.",
    ].join("\n");
    const invocations = extractInvocations("SKILL.md", markdown);
    expect(invocations.map(({ tokens, negated }) => [tokens[0], negated ?? false])).toEqual([
      ["validate", true],
      ["fetch", true],
      ["deplyo", false],
      ["create", false],
    ]);
    expect(invocations.flatMap((invocation) => checkInvocation(tree, invocation))).toMatchObject([
      { token: "deplyo" },
      { token: "--output-dir" },
    ]);
  });
});

describe("checkInvocation", () => {
  test("accepts commands, their options, global options and help", () => {
    expect(check("agentcore deploy --target prod -y --region us-east-1 --json")).toEqual([]);
    expect(check("agentcore add credentials api-key --name K --api-key=abc")).toEqual([]);
    expect(check("agentcore create --help")).toEqual([]);
    expect(check("agentcore config telemetry.enabled false")).toEqual([]);
  });

  test("reports a removed or misspelled subcommand with a suggestion", () => {
    expect(check("agentcore deplyo")).toMatchObject([
      { kind: "unknown-command", command: "agentcore", token: "deplyo", suggestion: "deploy" },
    ]);
    expect(check("agentcore validate")).toMatchObject([
      { kind: "unknown-command", token: "validate" },
    ]);
  });

  test("accepts global options before the subcommand and option values that start with -", () => {
    expect(check("agentcore --region us-east-1 deploy --target x")).toEqual([]);
    expect(check('agentcore deploy --target "-weird-name"')).toEqual([]);
    expect(check("agentcore deploy -yh")).toEqual([]);
    expect(check("agentcore --debug add bogus")).toMatchObject([
      { kind: "unknown-command", command: "agentcore add", token: "bogus" },
    ]);
  });

  test("reports a removed option", () => {
    expect(check("agentcore create --name A --output-dir out")).toMatchObject([
      { kind: "unknown-option", command: "agentcore create", token: "--output-dir" },
    ]);
  });

  test("points a group that lost its options at its subcommands", () => {
    expect(check("agentcore add credentials payment --name P")).toMatchObject([
      {
        kind: "unknown-option",
        command: "agentcore add credentials payment",
        subcommands: ["stripe"],
      },
    ]);
  });

  test("skips placeholders and prose shorthand", () => {
    expect(check("agentcore <command> --flag")).toEqual([]);
    expect(check("agentcore traces runtime list/get")).toEqual([]);
    expect(check("agentcore deploy --target $TARGET -- --anything")).toEqual([]);
    expect(check("agentcore traces runtime --since -5")).toEqual([]);
  });
});

describe("renderMarkdown", () => {
  test("links findings when given a base URL", () => {
    const findings = check("agentcore deplyo").map((finding) => ({ ...finding, line: 7 }));
    const markdown = renderMarkdown(findings, 3, "https://github.com/o/r/blob/abc");
    expect(markdown).toContain("[SKILL.md:7](https://github.com/o/r/blob/abc/SKILL.md#L7)");
    expect(markdown).toContain('did you mean "deploy"?');
    expect(renderMarkdown([], 3)).toContain("No drift");
    const skipped = extractInvocations("SKILL.md", "There is no `agentcore validate`.");
    expect(renderMarkdown([], 3, undefined, skipped)).toContain("SKILL.md:1: `agentcore validate`");
  });
});
