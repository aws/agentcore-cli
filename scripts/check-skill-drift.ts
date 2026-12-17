#!/usr/bin/env bun
/**
 * Checks that the `agentcore` commands and options quoted in agent skills still exist in this CLI.
 *
 * Skills (SKILL.md and their references) are published separately from the CLI, so a renamed command
 * or a removed flag leaves them telling agents to run something that no longer works. This script reads
 * every Markdown file under the given directories, pulls out each `agentcore ...` invocation from shell
 * code blocks and inline code, and resolves it against the command tree that `agentcore --help` reports.
 *
 * Usage:
 *   bun scripts/check-skill-drift.ts --skills-dir <dir> [--skills-dir <dir>...]
 *     [--json <file>] [--markdown <file>] [--link-base <url>]
 *
 * Exit codes: 0 no drift, 1 drift found, 2 the check itself could not run.
 */

import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { entryForCommand } from "./generate-command-reference.mjs";

export interface CommandEntry {
  name: string;
  params: { name: string }[];
  members: CommandEntry[];
}

export interface CommandNode {
  path: string[];
  flags: Set<string>;
  /** Flags that take a value, as in "--target <target>", so the next word is not a flag. */
  valueFlags: Set<string>;
  hasArguments: boolean;
  children: Map<string, CommandNode>;
}

export interface Invocation {
  file: string;
  line: number;
  text: string;
  tokens: string[];
  /** The prose around an inline mention says the command is gone, as in "There is no `agentcore validate`". */
  negated?: boolean;
}

export interface Finding {
  file: string;
  line: number;
  text: string;
  kind: "unknown-command" | "unknown-option";
  command: string;
  token: string;
  suggestion?: string;
  /** Set when the command is a group, which only runs one of these subcommands. */
  subcommands?: string[];
}

// Languages whose fenced blocks hold shell commands. Code in other languages, such as Python calling
// subprocess, quotes the CLI differently and is out of scope.
const SHELL_FENCES = new Set([
  "",
  "bash",
  "sh",
  "shell",
  "zsh",
  "console",
  "shell-session",
  "terminal",
  "text",
  "txt",
  "powershell",
  "ps1",
  "pwsh",
  "cmd",
  "bat",
]);

/** Builds a lookup tree from the entries that generate-command-reference.mjs reads out of `--help`. */
export function buildCommandTree(root: CommandEntry): CommandNode {
  const globalFlags = flagsOf(root);
  const globalValueFlags = flagsOf(root, true);
  const toNode = (entry: CommandEntry, path: string[]): CommandNode => {
    const node: CommandNode = {
      path,
      flags: new Set([...globalFlags, ...flagsOf(entry), "-h", "--help"]),
      valueFlags: new Set([...globalValueFlags, ...flagsOf(entry, true)]),
      hasArguments: entry.params.some((param) => !param.name.startsWith("-")),
      children: new Map(),
    };
    for (const member of entry.members) {
      const name = member.name.split(" ").at(-1)!;
      node.children.set(name, toNode(member, [...path, name]));
    }
    return node;
  };
  return toNode(root, []);
}

function flagsOf(entry: CommandEntry, takingValues = false): Set<string> {
  const flags = new Set<string>();
  for (const param of entry.params) {
    if (takingValues && !/[<[]/.test(param.name)) continue;
    // "-n, --name <name>" declares both -n and --name; the <name> placeholder is not a flag.
    for (const match of param.name.matchAll(/(?:^|[\s,])(--?[A-Za-z][\w-]*)/g))
      flags.add(match[1]!);
  }
  return flags;
}

/**
 * Splits a shell command line into commands and each command into words. Quotes are honored, so an
 * operator inside a quoted argument does not end the command, and a comment ends the line.
 */
export function shellCommands(line: string): string[][] {
  const commands: string[][] = [];
  let words: string[] = [];
  let current = "";
  let inWord = false;
  let quote: string | undefined;
  const endWord = () => {
    if (inWord) words.push(current);
    current = "";
    inWord = false;
  };
  const endCommand = () => {
    endWord();
    if (words.length) commands.push(words);
    words = [];
  };
  for (let i = 0; i < line.length; i++) {
    const char = line[i]!;
    if (quote) {
      if (char === quote) quote = undefined;
      else if (char === "\\" && quote === '"' && i + 1 < line.length) current += line[++i];
      else current += char;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      inWord = true;
    } else if (char === "\\" && i + 1 < line.length) {
      current += line[++i];
      inWord = true;
    } else if (/\s/.test(char)) {
      endWord();
    } else if (char === "#" && !inWord) {
      break;
    } else if ("&|;()`".includes(char) || (char === "$" && line[i + 1] === "(")) {
      // && || ; | & ( ) $( and backticks all start a new command.
      endCommand();
      if (char === "$") i++;
    } else {
      current += char;
      inWord = true;
    }
  }
  endCommand();
  return commands;
}

// Words that run the command that follows them, as in `if agentcore status; then` or `time agentcore deploy`.
const COMMAND_PREFIXES = new Set([
  "if",
  "then",
  "else",
  "elif",
  "do",
  "while",
  "until",
  "!",
  "time",
  "sudo",
  "env",
  "exec",
  "command",
  "nohup",
  "xargs",
  "watch",
]);

/** Returns the arguments after `agentcore` for each invocation on a line, or none. */
export function invocationsInLine(line: string): string[][] {
  // Prompts in console transcripts, such as "$ agentcore deploy" or "PS C:\\app> agentcore deploy".
  const stripped = line.replace(/^\s*(?:\$|>|PS>|PS [^>]*>)\s+/, "");
  const found: string[][] = [];
  for (const words of shellCommands(stripped)) {
    let start = 0;
    // Environment assignments (FOO=bar agentcore ...) and shell keywords before the command.
    while (
      start < words.length &&
      (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[start]!) || COMMAND_PREFIXES.has(words[start]!))
    ) {
      start++;
    }
    // Package runners: npx, bunx, pnpx, npm exec, pnpm dlx, yarn dlx.
    const runner = words[start] ?? "";
    const subRunner = `${runner} ${words[start + 1] ?? ""}`;
    if (
      ["npx", "bunx", "pnpx"].includes(runner) ||
      ["npm exec", "pnpm dlx", "yarn dlx"].includes(subRunner)
    ) {
      start += runner === "npm" || runner === "pnpm" || runner === "yarn" ? 2 : 1;
      let fromPackage = false;
      while (start < words.length && words[start]!.startsWith("-")) {
        const option = words[start]!;
        start++;
        if (option === "--package" || option === "-p") {
          fromPackage = /^@aws\/agentcore(@\S+)?$/.test(words[start] ?? "");
          start++;
        } else if (option.startsWith("--package=")) {
          fromPackage = /^--package=@aws\/agentcore(@\S+)?$/.test(option);
        } else if (option === "--") {
          break;
        }
      }
      const target = words[start] ?? "";
      if (/^@aws\/agentcore(@\S+)?$/.test(target) || (fromPackage && target === "agentcore")) {
        found.push(words.slice(start + 1));
      }
      continue;
    }
    // The binary by name or by path, such as ./node_modules/.bin/agentcore.
    if (/(?:^|\/)agentcore(?:\.exe)?$/.test(words[start] ?? "")) found.push(words.slice(start + 1));
  }
  return found;
}

/** Pulls every `agentcore` invocation out of a Markdown document. */
export function extractInvocations(file: string, markdown: string): Invocation[] {
  const invocations: Invocation[] = [];
  const lines = markdown.split(/\r?\n/);
  let fence: { marker: string; shell: boolean } | undefined;
  let pending: { text: string; line: number } | undefined;

  const emit = (text: string, line: number, negated = false) => {
    for (const tokens of invocationsInLine(text)) {
      invocations.push({ file, line, text: text.trim(), tokens, ...(negated ? { negated } : {}) });
    }
  };

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})\s*([\w+-]*)/);
    if (fence) {
      if (fenceMatch && fenceMatch[1]!.startsWith(fence.marker) && !fenceMatch[2]) {
        if (pending) emit(pending.text, pending.line);
        pending = undefined;
        fence = undefined;
        continue;
      }
      if (!fence.shell) continue;
      // Join backslash (and PowerShell backtick) continuations into one logical command.
      const continued = /(?:\\|\s`)\s*$/.test(line);
      const piece = continued ? line.replace(/(?:\\|`)\s*$/, " ") : line;
      pending = pending
        ? { text: pending.text + piece, line: pending.line }
        : { text: piece, line: index + 1 };
      if (!continued) {
        emit(pending.text, pending.line);
        pending = undefined;
      }
      continue;
    }
    if (fenceMatch) {
      fence = { marker: fenceMatch[1]!, shell: SHELL_FENCES.has(fenceMatch[2]!.toLowerCase()) };
      continue;
    }
    // Inline code spans in prose, such as `agentcore deploy --target prod`.
    for (const span of line.matchAll(/(`+)([^`]+?)\1/g)) {
      emit(span[2]!, index + 1, isNegated(line, span.index!, span[0].length));
    }
  }
  return invocations;
}

// A mention that describes what no longer exists, rather than what to run: the phrase must sit right
// next to the code span, as in "There is no `agentcore validate`" or "`agentcore fetch` was removed".
const NEGATED_BEFORE =
  /(?:\bthere is no|\bthere's no|\bno such|\binstead of|\bthe (?:old|legacy|removed|deprecated|v0)|\b(?:old|legacy|removed|deprecated|v0)(?: command)?)\s*$/i;
const NEGATED_AFTER =
  /^\s*(?:command\s+|commands\s+)?(?:is|are|was|were|has been|have been)\s+(?:absent|removed|deprecated|gone|no longer)\b|^\s*(?:command\s+)?(?:no longer exists|does not exist|doesn't exist)\b/i;

function isNegated(line: string, start: number, length: number): boolean {
  return (
    NEGATED_BEFORE.test(line.slice(0, start)) || NEGATED_AFTER.test(line.slice(start + length))
  );
}

function isPlaceholder(token: string): boolean {
  return /[<>{}[\]]|\.\.\.|…|\$/.test(token) || /^[A-Z][A-Z0-9_]+$/.test(token);
}

// Prose shorthand for several subcommands at once, such as "list/get" or "start|stop".
function isAlternation(token: string): boolean {
  return /^[a-z][\w-]*([/|][a-z][\w-]*)+$/.test(token);
}

/** Resolves an invocation against the command tree and returns what no longer exists. */
export function checkInvocation(tree: CommandNode, invocation: Invocation): Finding[] {
  const findings: Finding[] = [];
  if (invocation.negated) return findings;
  let node = tree;
  let index = 0;
  const tokens = invocation.tokens;

  // Descend through subcommands until the first word that is not one. Options the current command
  // knows, such as global options before the subcommand, are stepped over with their values.
  while (index < tokens.length) {
    const token = tokens[index]!;
    if (token.startsWith("-")) {
      const flag = token.split("=")[0]!;
      if (!node.flags.has(flag)) break;
      index += node.valueFlags.has(flag) && !token.includes("=") ? 2 : 1;
      continue;
    }
    if (isPlaceholder(token) || isAlternation(token)) {
      // Where a subcommand could go, the placeholder hides which command the options belong to.
      if (node.children.size > 0) return findings;
      break;
    }
    const child = node.children.get(token);
    if (!child) {
      // A group without its own arguments only accepts subcommands, so any other word is a typo or a
      // command that was renamed or removed.
      if (node.children.size > 0 && !node.hasArguments) {
        findings.push(
          finding(
            invocation,
            "unknown-command",
            node,
            token,
            closest(token, [...node.children.keys()]),
          ),
        );
        return findings;
      }
      break;
    }
    node = child;
    index++;
  }

  for (; index < tokens.length; index++) {
    const token = tokens[index]!;
    if (token === "--") break;
    if (!token.startsWith("-") || token === "-" || isPlaceholder(token)) continue;
    const flag = token.split("=")[0]!;
    // Negative numbers are option values, not flags.
    if (/^-\d/.test(flag)) continue;
    if (node.flags.has(flag)) {
      // The next word is this option's value even when it starts with "-".
      if (node.valueFlags.has(flag) && !token.includes("=")) index++;
      continue;
    }
    // Bundled short flags, such as -yv for -y -v.
    if (/^-[A-Za-z]{2,}$/.test(flag) && [...flag.slice(1)].every((c) => node.flags.has(`-${c}`))) {
      continue;
    }
    findings.push(
      finding(invocation, "unknown-option", node, flag, closest(flag, [...node.flags])),
    );
  }
  return findings;
}

function finding(
  invocation: Invocation,
  kind: Finding["kind"],
  node: CommandNode,
  token: string,
  suggestion: string | undefined,
): Finding {
  return {
    file: invocation.file,
    line: invocation.line,
    text: invocation.text,
    kind,
    command: ["agentcore", ...node.path].join(" "),
    token,
    ...(suggestion ? { suggestion } : {}),
    ...(node.children.size && !node.hasArguments ? { subcommands: [...node.children.keys()] } : {}),
  };
}

function closest(word: string, candidates: string[]): string | undefined {
  let best: string | undefined;
  let bestDistance = Infinity;
  for (const candidate of candidates) {
    const distance = levenshtein(word, candidate);
    if (distance < bestDistance) {
      best = candidate;
      bestDistance = distance;
    }
  }
  return best !== undefined && bestDistance <= Math.max(2, Math.floor(word.length / 3))
    ? best
    : undefined;
}

function levenshtein(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min(
        previous[j]! + 1,
        current[j - 1]! + 1,
        previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    previous = current;
  }
  return previous[b.length]!;
}

async function markdownFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true, recursive: true });
  return entries
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".md"))
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();
}

function describe(finding: Finding): string {
  const hint = finding.suggestion
    ? ` (did you mean "${finding.suggestion}"?)`
    : finding.kind === "unknown-option" && finding.subcommands
      ? ` (it now takes a subcommand: ${finding.subcommands.join(", ")})`
      : "";
  return finding.kind === "unknown-command"
    ? `"${finding.command}" has no subcommand "${finding.token}"${hint}`
    : `"${finding.command}" has no option "${finding.token}"${hint}`;
}

export function renderMarkdown(
  findings: Finding[],
  scanned: number,
  linkBase?: string,
  skipped: Invocation[] = [],
): string {
  const where = (file: string, line: number) => {
    const location = `${file}:${line}`;
    return linkBase ? `[${location}](${linkBase}/${file}#L${line})` : location;
  };
  const quote = (text: string) => `\`${text.replaceAll("|", "\\|").replaceAll("`", "'")}\``;
  const output = ["## Skill drift check", ""];
  if (!findings.length) {
    output.push(`No drift: every \`agentcore\` command quoted in ${scanned} invocations resolves.`);
  } else {
    output.push(
      `${findings.length} problem(s) in the ${scanned} \`agentcore\` invocations quoted in skills: these no longer resolve against this CLI.`,
      "",
      "| Location | Problem | Quoted command |",
      "| --- | --- | --- |",
    );
    for (const finding of findings) {
      const problem = describe(finding).replaceAll("|", "\\|");
      output.push(`| ${where(finding.file, finding.line)} | ${problem} | ${quote(finding.text)} |`);
    }
  }
  if (skipped.length) {
    output.push(
      "",
      "<details>",
      `<summary>${skipped.length} mention(s) skipped because the prose says the command no longer exists</summary>`,
      "",
      ...skipped.map(
        (invocation) => `- ${where(invocation.file, invocation.line)}: ${quote(invocation.text)}`,
      ),
      "",
      "</details>",
    );
  }
  return `${output.join("\n")}\n`;
}

function getArgs(flag: string): string[] {
  const values: string[] = [];
  process.argv.forEach((arg, index) => {
    if (arg === flag && process.argv[index + 1]) values.push(process.argv[index + 1]!);
  });
  return values;
}

async function main(): Promise<number> {
  const dirs = getArgs("--skills-dir").map((dir) => resolve(dir));
  if (!dirs.length) {
    process.stderr.write(
      "Usage: check-skill-drift.ts --skills-dir <dir> [--skills-dir <dir>...]\n",
    );
    return 2;
  }
  const base = getArgs("--base")[0] ?? process.cwd();

  // Read help with an empty home so local config cannot change the command tree.
  const home = await mkdtemp(join(tmpdir(), "agentcore-skill-drift-"));
  let tree: CommandNode;
  try {
    tree = buildCommandTree(entryForCommand([], { ...process.env, HOME: home, USERPROFILE: home }));
  } finally {
    await rm(home, { recursive: true, force: true });
  }

  const invocations: Invocation[] = [];
  for (const dir of dirs) {
    for (const file of await markdownFiles(dir)) {
      invocations.push(...extractInvocations(relative(base, file), await readFile(file, "utf8")));
    }
  }
  if (!invocations.length) {
    // A green run must mean the skills were read, not that the paths moved and nothing was found.
    process.stderr.write("No agentcore invocations found: check the --skills-dir paths\n");
    return 2;
  }
  const findings = invocations.flatMap((invocation) => checkInvocation(tree, invocation));
  const skipped = invocations.filter((invocation) => invocation.negated);

  for (const finding of findings) {
    process.stdout.write(
      `${finding.file}:${finding.line}: ${describe(finding)}\n    ${finding.text}\n`,
    );
  }
  process.stderr.write(
    `Checked ${invocations.length} agentcore invocations in ${dirs.length} director${dirs.length === 1 ? "y" : "ies"}: ${findings.length} drift finding(s), ${skipped.length} skipped as mentions of what no longer exists\n`,
  );

  const json = getArgs("--json")[0];
  if (json)
    await writeFile(
      json,
      `${JSON.stringify({ scanned: invocations.length, findings, skipped }, null, 2)}\n`,
    );
  const markdown = getArgs("--markdown")[0];
  if (markdown)
    await writeFile(
      markdown,
      renderMarkdown(findings, invocations.length, getArgs("--link-base")[0], skipped),
    );

  return findings.length ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = await main();
  } catch (error) {
    process.stderr.write(
      `Skill drift check could not run: ${error instanceof Error ? error.message : error}\n`,
    );
    process.exitCode = 2;
  }
}
