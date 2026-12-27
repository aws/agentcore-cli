/**
 * Reads Box's own resolution of each boxed agent's local box profile, and the profile's policy
 * files, as Box reads them, runs the profile and policy parsers on them, and builds the Box network
 * model of each runtime that runs its agent in a box.
 */
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import { z } from "zod";
import { credentialEnvVarName } from "../../projectSchemas/credential";
import type { ProjectSpec } from "../../projectSchemas/project";
import type { ProjectRuntime } from "../../projectSchemas/runtime";
import { InvalidEnvironmentError, ProjectStateError } from "../../errors/errors";
import type { PolicyFileCopy } from "./backends/boxContainer";
import type { PassthroughGatewayCheck } from "./backends/cdk/compatibility";
import { DEFAULT_EGRESS_BEDROCK_REGION } from "../../handlers/project/shortcuts";
import { addBoxGatewayTargets, BOX_BEDROCK_POLICY_FILE } from "./boxMemory";
import {
  BOX_BEDROCK_PACK,
  boxLocalDir,
  boxLocalProfileFile,
  boxLocalProfilePath,
  boxStartFolder,
  runtimeRunsInBox,
} from "./templates/boxProfile";
import { readBoxGatewayTargets } from "./boxGatewayTargets";
import {
  boxGatewayOf,
  buildBoxNetwork,
  parseResolvedPolicy,
  parseResolvedProfile,
  profilePlaces,
  profilePolicyFiles,
  type BoxNetwork,
  type BoxNetworkFailure,
  type ParsedPolicy,
  type PolicyFileText,
} from "./boxNetwork";
import type { BoxProfileResolver, ResolvedBoxProfile } from "./boxProfileResolver";
import { boxTelemetrySecretVariable } from "./boxTelemetrySecrets";
import { profileKeyPlaces } from "./runtimeProfile/context";
import { isTable } from "./runtimeProfile/projectPaths";
import type { TomlTable } from "./runtimeProfile/types";

/** The policy of an agent that has no local box profile at `profilePath`. */
const noPolicy = (profilePath: string): ParsedPolicy => ({
  profile: { path: profilePath, egress: {}, mcp: {}, policyFiles: [] },
  statements: [],
  places: new Map(),
});

/**
 * The Box network model of each runtime of `spec` that runs its agent in a box, from the agent's
 * own local box profile as `resolver` resolves it for a build in `region`. A project with no box
 * runtime resolves nothing. Throws, naming the file, for a box runtime with no local box profile.
 */
export async function readBoxNetworks(
  spec: ProjectSpec,
  projectRoot: string,
  resolver: BoxProfileResolver,
  region: string = DEFAULT_EGRESS_BEDROCK_REGION,
  /** What the check of the @aws/agentcore-cdk of the project gives for `passthrough.gateway`. */
  projectGatewayCheck?: PassthroughGatewayCheck,
): Promise<BoxNetwork[]> {
  const runtimes = spec.runtimes.filter((runtime) => runtimeRunsInBox(spec, runtime));
  if (runtimes.length === 0) return [];
  assertBoxRuntimesHaveProfiles(projectRoot, runtimes);
  // The model sees the target build adds for the model calls, so no host takes a second target for
  // its endpoint.
  const withDefaults = structuredClone(spec);
  addBoxGatewayTargets(withDefaults, region);
  const networks: BoxNetwork[] = [];
  const profilePaths: string[] = [];
  const keys: SharedKeys = new Map();
  const added: NewCredentials = new Map();
  const record = readBoxGatewayTargets(projectRoot);
  for (const runtime of runtimes) {
    // ProjectSpecSchema requires a Box project to keep a gateway bound to each runtime.
    const entry = boxGatewayOf(withDefaults, runtime.name);
    if (!entry) continue;
    // Each boxed agent reads its own .box/<name>/local profile and policy files.
    const {
      parsed,
      failures: found,
      notes,
    } = await readResolvedPolicy(projectRoot, runtime, resolver, region);
    const granted = grantedActions(projectRoot, entry.name, entry.additionalPolicies ?? []);
    const network = buildBoxNetwork(parsed, found, {
      spec,
      runtime,
      gateway: entry.name,
      region,
      targets: entry.targets,
      grantedActions: granted.actions,
      ...(projectGatewayCheck && { projectGatewayCheck }),
      ...(record &&
        Object.hasOwn(record, entry.name) && { ownedTargets: new Set(record[entry.name]) }),
    });
    networks.push({
      ...network,
      warnings: [...notes, ...network.warnings, ...granted.warnings],
      failures: [
        ...network.failures,
        ...sharedKeyFailures(network, parsed, keys),
        ...newCredentialNameFailures(network, parsed, spec, added),
      ],
    });
    profilePaths.push(parsed.profile.path);
  }
  const shared = sharedTelemetryVariableFailures(networks, profilePaths);
  return networks.map((network, index) => {
    const failures = shared[index] ?? [];
    return failures.length === 0
      ? network
      : { ...network, failures: [...network.failures, ...failures] };
  });
}

/**
 * For each of `networks`, the failures of its third-party telemetry targets. A target fails when
 * deploy reads its key from a variable that a target of an earlier box runtime also reads, or that
 * the API key credential of an entry of a different box runtime reads. One variable holds one key.
 * The model of a runtime does not carry a target whose variable a credential or a different target
 * of that runtime reads.
 */
function sharedTelemetryVariableFailures(
  networks: readonly BoxNetwork[],
  profilePaths: readonly string[],
): BoxNetworkFailure[][] {
  const credentials = new Map<string, { runtime: string; credential: string }[]>();
  for (const { runtime, hosts } of networks) {
    for (const { outboundAuth: auth } of hosts) {
      if (auth.kind !== "apiKey") continue;
      const variable = credentialEnvVarName(auth.credentialName);
      const users = credentials.get(variable) ?? [];
      credentials.set(variable, [...users, { runtime, credential: auth.credentialName }]);
    }
  }
  const readers = new Map<string, { runtime: string; target: string }>();
  return networks.map(({ runtime, thirdPartyTelemetry }, index) => {
    const failures: BoxNetworkFailure[] = [];
    for (const { name, secret } of thirdPartyTelemetry ?? []) {
      if (secret === undefined) continue;
      const variable = boxTelemetrySecretVariable(runtime, name);
      const reader = readers.get(variable);
      const credential = credentials.get(variable)?.find((user) => user.runtime !== runtime);
      const reads = `[telemetry.${name}] reads its key at deploy from ${variable}`;
      const place = profilePaths[index]!;
      if (reader !== undefined) {
        failures.push({
          code: "TELEMETRY_KEY_VARIABLE_SHARED",
          reason:
            `${reads}, and [telemetry.${reader.target}] of runtime '${reader.runtime}' reads ` +
            "its key from that variable too. Change the name of one of the two targets.",
          place,
        });
      } else if (credential !== undefined) {
        failures.push({
          code: "TELEMETRY_KEY_VARIABLE_SHARED",
          reason:
            `${reads}, and the API key credential '${credential.credential}' of runtime ` +
            `'${credential.runtime}' reads that variable too. Change the name of the target.`,
          place,
        });
      } else {
        readers.set(variable, { runtime, target: name });
      }
    }
    return failures;
  });
}

/**
 * Throws, naming each profile to create, when a runtime that runs its agent in a box has no local
 * box profile of its own: build has nothing to derive its AgentCore Runtime profile from.
 */
function assertBoxRuntimesHaveProfiles(
  projectRoot: string,
  runtimes: readonly ProjectSpec["runtimes"][number][],
): void {
  const missing = runtimes.filter(
    ({ name }) => !existsSync(boxLocalProfilePath(projectRoot, name)),
  );
  if (missing.length === 0) return;
  throw new ProjectStateError(
    missing
      .map(
        ({ name }) =>
          `runtime "${name}" runs its agent in a box (it has box.version in agentcore.json), but ` +
          `${boxLocalProfileFile(name)} does not exist. Create that box profile for the runtime, ` +
          "or remove its box.version, then retry.",
      )
      .join("\n"),
  );
}

/** By API key credential, the variable and the runtime of the first entry that takes it. */
type SharedKeys = Map<string, { readonly variable: string; readonly runtime: string }>;

/**
 * A failure for each `[egress]` entry of `network` whose API key credential an entry of an earlier
 * box runtime takes for another variable, as `keys` records them. Each runtime has its own
 * profile, but agentcore.json has one credential of each name, and one credential holds one key.
 */
function sharedKeyFailures(
  network: BoxNetwork,
  parsed: ParsedPolicy,
  keys: SharedKeys,
): BoxNetworkFailure[] {
  const failures: BoxNetworkFailure[] = [];
  for (const { outboundAuth: auth, sources } of network.hosts) {
    // Build copies the key of another variable to the credential's own, so it is the same key.
    if (auth.kind !== "apiKey" || auth.variable === credentialEnvVarName(auth.credentialName)) {
      continue;
    }
    const holder = keys.get(auth.credentialName);
    if (holder === undefined) {
      keys.set(auth.credentialName, { variable: auth.variable, runtime: network.runtime });
      continue;
    }
    // hostTargets already refuses two entries of one profile that share a credential.
    if (holder.variable === auth.variable || holder.runtime === network.runtime) continue;
    const source = sources.find((candidate) => candidate.kind === "entry");
    const entry = source?.kind === "entry" ? source.egressEntry : undefined;
    failures.push({
      code: "API_KEY_CREDENTIAL_SHARED",
      ...(entry !== undefined && { egressEntry: entry }),
      reason:
        `${entry === undefined ? "An entry" : `[egress.${entry}]`} needs the API key credential ` +
        `'${auth.credentialName}' for env://${auth.variable}, and runtime '${holder.runtime}' ` +
        `takes that credential for env://${holder.variable}. One credential holds one key. ` +
        "Rename the entry in one of the two profiles.",
      place:
        (entry === undefined ? undefined : parsed.profile.places?.entries.get(`egress.${entry}`)) ??
        parsed.profile.path,
    });
  }
  return failures;
}

/**
 * By the variable of each API key credential that build adds for an entry, the credential and the
 * runtime of the first entry that takes it.
 */
type NewCredentials = Map<string, { readonly credential: string; readonly runtime: string }>;

/**
 * A failure for each `env://` entry of `network` whose new API key credential derives the same
 * variable as the new credential of an entry of an earlier box runtime, as `added` records them.
 * The model of each runtime already refuses two such entries of one profile, and a credential of
 * agentcore.json. Two runtimes can share one credential of one name, but not one variable.
 */
function newCredentialNameFailures(
  network: BoxNetwork,
  parsed: ParsedPolicy,
  spec: ProjectSpec,
  added: NewCredentials,
): BoxNetworkFailure[] {
  const failures: BoxNetworkFailure[] = [];
  // An entry whose name the model refused gets no credential, so it holds no variable either.
  const refused = new Set(
    network.failures
      .filter(({ code }) => code === "CREDENTIAL_NAME_INVALID")
      .map(({ egressEntry, mcpEntry }) => egressEntry ?? mcpEntry),
  );
  const checked = new Set<string>();
  for (const { outboundAuth: auth, sources } of network.hosts) {
    if (auth.kind !== "apiKey") continue;
    const source = sources.find((candidate) => candidate.kind !== "rule");
    if (source === undefined) continue;
    const [table, name] =
      source.kind === "entry"
        ? (["egress", source.egressEntry] as const)
        : (["mcp", source.mcpEntry] as const);
    // Only a credential named after its entry, and not in agentcore.json, is new.
    if (auth.credentialName !== name || refused.has(name) || checked.has(name)) continue;
    checked.add(name);
    if (spec.credentials.some((credential) => credential.name === name)) continue;
    const variable = credentialEnvVarName(name);
    const holder = added.get(variable);
    if (holder === undefined) {
      added.set(variable, { credential: name, runtime: network.runtime });
      continue;
    }
    if (holder.credential === name || holder.runtime === network.runtime) continue;
    failures.push({
      code: "CREDENTIAL_NAME_INVALID",
      ...(table === "egress" ? { egressEntry: name } : { mcpEntry: name }),
      reason:
        `[${table}.${name}] reads its key from env://${auth.variable}, which build keeps in an ` +
        `API key credential named after the entry, and credential '${name}' would derive the ` +
        `same variable, ${variable}, as credential '${holder.credential}', which build adds for ` +
        `runtime '${holder.runtime}'. Rename the entry in one of the two profiles.`,
      place: parsed.profile.places?.entries.get(`${table}.${name}`) ?? parsed.profile.path,
    });
  }
  return failures;
}

/**
 * Each policy file the local box profile of `agentName` names, as an image's `.box-dist/` takes it
 * under `agentcore dev`, which stages the profile itself and not the Runtime one, runs no box
 * here, and builds no model. Throws, with every failure where it is, for a profile whose policy
 * files cannot be read and for a policy file Box would refuse.
 */
export function boxPolicyFileCopies(projectRoot: string, agentName: string): PolicyFileCopy[] {
  return policyFileCopies(projectRoot, agentName, "runtime");
}

/**
 * Each policy file the local box profile of `agentName` names, as `agentcore dev` copies it beside
 * its own copy of a CodeZip runtime's profile. Dev checks each file only as Box checks a policy
 * file, because the copy does not go to AgentCore Runtime; build applies the Runtime's names.
 */
export function boxDevPolicyFileCopies(projectRoot: string, agentName: string): PolicyFileCopy[] {
  return policyFileCopies(projectRoot, agentName, "dev");
}

function policyFileCopies(
  projectRoot: string,
  agentName: string,
  rules: PolicyFileRules,
): PolicyFileCopy[] {
  const profileFile = boxLocalProfileFile(agentName);
  const text = profileText(projectRoot, agentName);
  const named =
    text === undefined ? { ok: true as const, files: [] } : profilePolicyFiles(text, profileFile);
  const policies = text === undefined ? undefined : profilePlaces(text, profileFile).policies;
  const files = readPolicyFiles(
    projectRoot,
    agentName,
    named.ok ? named.files : [],
    policies,
    rules,
  );
  const failures = [...(named.ok ? [] : [named.failure]), ...files.failures];
  if (failures.length > 0) {
    const lines = failureLines(failures, profileFile);
    throw new ProjectStateError(
      [stoppedHeader("dev", lines.length, failures), ...lines].join("\n"),
    );
  }
  return (named.ok ? named.files : []).map((relative) => ({
    from: join(projectRoot, ...boxLocalDir(agentName).split("/"), ...relative.split("/")),
    relative,
  }));
}

/**
 * Box's resolution of the local box profile of `runtime` for a build in `region`, parsed, with
 * the profile's own policy files to place its rules and to stage, and what the resolver changed in
 * box's state; nothing when the agent has no local box profile.
 */
async function readResolvedPolicy(
  projectRoot: string,
  runtime: ProjectRuntime,
  resolver: BoxProfileResolver,
  region: string,
): Promise<{
  parsed: ParsedPolicy;
  failures: readonly BoxNetworkFailure[];
  notes: readonly string[];
}> {
  const agentName = runtime.name;
  const profileFile = boxLocalProfileFile(agentName);
  const text = profileText(projectRoot, agentName);
  if (text === undefined) return { parsed: noPolicy(profileFile), failures: [], notes: [] };
  const named = profilePolicyFiles(text, profileFile);
  const places = profilePlaces(text, profileFile);
  const files = readPolicyFiles(
    projectRoot,
    agentName,
    named.ok ? named.files : [],
    places.policies,
  );
  // The Runtime profile sets `[options] bedrock.region` to the region build builds for, so Box
  // resolves @box/bedrock's route for that region, not the one `agentcore dev` uses. A profile with
  // a failure of its own stops build either way, so Box resolves it as it is.
  const forRegion =
    named.ok && files.failures.length === 0 ? profileForRegion(text, region) : undefined;
  const startFolder = boxStartFolder(runtime);
  const resolved =
    forRegion === undefined
      ? await resolver.resolve(projectRoot, profileFile, startFolder)
      : await resolveCopy(projectRoot, agentName, resolver, forRegion, files.texts, startFolder);
  const profile = parseResolvedProfile(resolved, named.ok ? named.files : [], profileFile);
  const source = profileSource(text, profileFile);
  const policy = parseResolvedPolicy(
    { ...profile.profile, places, ...(source && { source }) },
    resolved.policy,
    files.texts,
  );
  return {
    parsed: policy.parsed,
    failures: [
      ...(named.ok ? [] : [named.failure]),
      ...profile.failures,
      ...files.failures,
      ...policy.failures,
    ],
    notes: resolved.notes ?? [],
  };
}

/**
 * The box profile `text` at `profileFile` as a TOML table, with where it sets each key, or
 * `undefined` when it is not TOML; the profile parser stops build for that.
 */
function profileSource(text: string, profileFile: string): ParsedProfileSource | undefined {
  try {
    return { table: parseToml(text), places: profileKeyPlaces(text, profileFile) };
  } catch {
    return undefined;
  }
}

type ParsedProfileSource = NonNullable<ParsedPolicy["profile"]["source"]>;

/** The text of the local box profile of `agentName`, or `undefined` when the agent has none. */
function profileText(projectRoot: string, agentName: string): string | undefined {
  const path = boxLocalProfilePath(projectRoot, agentName);
  return existsSync(path) ? readFileSync(path, "utf8") : undefined;
}

/** The `[options] bedrock.region` of the profile `table`, as a dotted or a quoted key. */
function bedrockRegionOf(table: Record<string, unknown>): unknown {
  const options = isTable(table.options) ? table.options : {};
  return isTable(options.bedrock) && options.bedrock.region !== undefined
    ? options.bedrock.region
    : options["bedrock.region"];
}

/**
 * The box profile `text` with `[options] bedrock.region` set to `region`, as the AgentCore Runtime
 * profile sets it, or `undefined` when the profile imports no @box/bedrock or already has that
 * region. An edit of the line that sets the region keeps every other line where it is.
 */
function profileForRegion(text: string, region: string): string | undefined {
  let table: TomlTable;
  try {
    table = parseToml(text);
  } catch {
    return undefined;
  }
  const packs = Array.isArray(table.packs) ? table.packs : [];
  if (!packs.includes(BOX_BEDROCK_PACK) || bedrockRegionOf(table) === region) return undefined;
  const line =
    /^(\s*(?:bedrock\s*\.\s*region|"bedrock\.region"|'bedrock\.region')\s*=\s*)(?:"[^"\n]*"|'[^'\n]*')/m;
  const edited = text.replace(line, (_, key: string) => `${key}${JSON.stringify(region)}`);
  try {
    if (edited !== text && bedrockRegionOf(parseToml(edited)) === region) return edited;
  } catch {
    // The edit set another key, or broke the TOML, so the copy is written from the table.
  }
  const { "bedrock.region": _quoted, ...options } = isTable(table.options) ? table.options : {};
  const bedrock = isTable(options.bedrock) ? options.bedrock : {};
  return stringifyToml({ ...table, options: { ...options, bedrock: { ...bedrock, region } } });
}

/** The longest profile name that box takes. */
const BOX_PROFILE_NAME_MAX = 64;

/** What the `[profile] name` of build's copy of a local box profile ends in. */
const BUILD_COPY_SUFFIX = "-build";

/** Build's copy of a local box profile, and the name it gives the copy in place of `own`. */
export interface BuildCopyProfile {
  readonly text: string;
  readonly name?: { readonly own: string; readonly copy: string };
}

/**
 * `text`, a local box profile, with its `[profile] name` ended in `-build`; `text` itself when it
 * names no profile. `box run` binds a profile name to the one file it runs
 * (`~/.strands/box/storage/<name>/.profile-source`), and box refuses each other file with that
 * name. Dev, or the user, can run the local profile itself, so build's copy takes a name of its
 * own. `box profile show` binds no name, so no record is left. Only the line of the name changes,
 * so each line that box names in an error is that line of the local profile.
 */
export function buildCopyProfile(text: string): BuildCopyProfile {
  let table: TomlTable;
  try {
    table = parseToml(text);
  } catch {
    return { text };
  }
  const profile = isTable(table.profile) ? table.profile : undefined;
  if (profile === undefined || typeof profile.name !== "string") return { text };
  const own = profile.name;
  const name = `${own.slice(0, BOX_PROFILE_NAME_MAX - BUILD_COPY_SUFFIX.length)}${BUILD_COPY_SUFFIX}`;
  const header = /^[ \t]*\[[ \t]*profile[ \t]*\][^\n]*(?:\n|$)/m.exec(text);
  if (header !== null) {
    const start = header.index + header[0].length;
    const next = /^[ \t]*\[/m.exec(text.slice(start));
    const end = next === null ? text.length : start + next.index;
    const body = text
      .slice(start, end)
      .replace(
        /^([ \t]*name[ \t]*=[ \t]*)(?:"[^"\n]*"|'[^'\n]*')/m,
        (_, key: string) => `${key}${JSON.stringify(name)}`,
      );
    const edited = text.slice(0, start) + body + text.slice(end);
    try {
      const parsed = parseToml(edited);
      if (isTable(parsed.profile) && parsed.profile.name === name) {
        return { text: edited, name: { own, copy: name } };
      }
    } catch {
      // The edit broke the TOML, so the copy is written from the table.
    }
  }
  return {
    text: stringifyToml({ ...table, profile: { ...profile, name } }),
    name: { own, copy: name },
  };
}

/** A line break of box's error text: box indents the next line. */
const BOX_WRAP = String.raw`\n[ \t]*`;

/**
 * `text` with each `from` replaced by `to`, also where box wrapped `from` onto more lines. Box
 * wraps an error at a space, or inside a word that is longer than a line.
 */
export function replaceWrapped(text: string, from: string, to: string): string {
  const chars = [...from];
  const pattern = chars
    .map((char, index) => {
      if (char === " ") return `(?: |${BOX_WRAP})`;
      const escaped = char.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
      const last = index === chars.length - 1 || chars[index + 1] === " ";
      return last ? escaped : `${escaped}(?:${BOX_WRAP})?`;
    })
    .join("");
  return text.replace(new RegExp(pattern, "g"), () => to);
}

/**
 * Box's resolution of the local box profile `text` of `agentName`, from a copy in a temporary
 * folder beside a copy of each policy file of `policies`, under its own name (buildCopyProfile).
 * Box's errors name the profile, its folder, and its name, not the copy.
 */
async function resolveCopy(
  projectRoot: string,
  agentName: string,
  resolver: BoxProfileResolver,
  text: string,
  policies: readonly PolicyFileText[],
  startFolder: string,
): Promise<ResolvedBoxProfile> {
  const localDir = boxLocalDir(agentName);
  const folder = realpathSync(await mkdtemp(join(tmpdir(), "agentcore-box-profile-")));
  const copy = join(folder, "profile.toml");
  const named = buildCopyProfile(text);
  try {
    await writeFile(copy, named.text);
    for (const policy of policies) {
      const to = join(folder, ...policy.file.slice(`${localDir}/`.length).split("/"));
      await mkdir(dirname(to), { recursive: true });
      await writeFile(to, policy.text);
    }
    return await resolver.resolve(projectRoot, copy, startFolder);
  } catch (error) {
    if (!(error instanceof InvalidEnvironmentError)) throw error;
    let message = replaceWrapped(error.message, copy, boxLocalProfileFile(agentName));
    message = replaceWrapped(message, folder, join(projectRoot, ...localDir.split("/")));
    if (named.name !== undefined) {
      message = replaceWrapped(message, named.name.copy, named.name.own);
    }
    throw new InvalidEnvironmentError(message, { cause: error });
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

/**
 * Each policy file the local box profile of `agentName` names, read as Box reads it: a regular
 * file with one link, inside `.box/<name>/local/`, and a failure for each other one, at
 * `policies`, the place the profile names it.
 */
function readPolicyFiles(
  projectRoot: string,
  agentName: string,
  files: readonly string[],
  policies: string = boxLocalProfileFile(agentName),
  rules: PolicyFileRules = "runtime",
): { texts: PolicyFileText[]; failures: BoxNetworkFailure[] } {
  const localDir = boxLocalDir(agentName);
  const folder = join(projectRoot, ...localDir.split("/"));
  const texts: PolicyFileText[] = [];
  const failures: BoxNetworkFailure[] = [];
  for (const file of files) {
    const shown = `${localDir}/${file}`;
    const problem =
      (rules === "runtime" ? policyPathProblem(file, shown) : devCopyPathProblem(file, shown)) ??
      policyFileProblem(folder, join(folder, ...file.split("/")), file, shown, localDir);
    if (problem !== undefined) {
      failures.push({ code: "INVALID_POLICY_FILE", reason: problem, place: policies });
      continue;
    }
    texts.push({ file: shown, text: readFileSync(join(folder, ...file.split("/")), "utf8") });
  }
  return { texts, failures };
}

/** What `.box-dist/` and the image's `/opt/box/` hold for box itself, which no policy file takes. */
const BOX_DIST_NAMES: ReadonlySet<string> = new Set([
  "box",
  "strands-box-sock-alias",
  "strands-box-contain-trampoline",
  "resources",
  "profile.toml",
  ".gitignore",
]);

/**
 * The names a policy file must have: `runtime` for a copy that goes to AgentCore Runtime or into
 * an image, and `dev` for the copy beside `agentcore dev`'s own copy of a CodeZip profile.
 */
type PolicyFileRules = "runtime" | "dev";

/**
 * Why `agentcore dev` cannot put the policy file `file`, shown as `shown`, beside its copy of the
 * profile, if it cannot: that copy is `profile.toml`, the profile's own file.
 */
function devCopyPathProblem(file: string, shown: string): string | undefined {
  if (file !== "profile.toml") return undefined;
  return (
    `${shown} is the profile's own file, and Box reads a policy file in \`policies\`, not a ` +
    "profile. Name the policy file in `policies`."
  );
}

/**
 * Why the Runtime cannot take a copy of the policy file `file`, shown as `shown`, beside its
 * profile, if it cannot.
 */
function policyPathProblem(file: string, shown: string): string | undefined {
  if (!/^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/.test(file)) {
    return (
      `${shown} has a character other than a letter, a digit, ".", "_", "-", or "/" in its ` +
      "path, and deploy cannot copy it to AgentCore Runtime. Rename the file."
    );
  }
  const first = file.split("/")[0]!;
  if (BOX_DIST_NAMES.has(first)) {
    return (
      `${shown} takes the name "${first}", which Box keeps for its own files on AgentCore ` +
      `Runtime. Rename the ${first === file ? "file" : "folder"}.`
    );
  }
  return undefined;
}

/**
 * Why Box would refuse the policy file at `path`, inside `folder`, which is `localDir` from the
 * project root, or `undefined` when it reads it.
 */
function policyFileProblem(
  folder: string,
  path: string,
  file: string,
  shown: string,
  localDir: string,
): string | undefined {
  if (!existsSync(path)) {
    return `\`policies\` names ${file}, but ${shown} does not exist. Create it, or remove it from \`policies\`.`;
  }
  const inside = relative(realpathSync(folder), realpathSync(path));
  if (inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
    return `${shown} is a symbolic link to a file outside ${localDir}/, which Box does not read. Put the policy file itself in ${localDir}/.`;
  }
  const stat = statSync(path);
  if (stat.isDirectory())
    return `${shown} is a folder, not a policy file. Name a file in \`policies\`.`;
  if (!stat.isFile()) return `${shown} is not a regular file. Name a policy file in \`policies\`.`;
  if (stat.nlink > 1) {
    return `${shown} has ${stat.nlink} hard links, and Box reads only a policy file with one. Replace it with a copy.`;
  }
  return undefined;
}

/** The part of an IAM policy document that build reads: one statement, or a list of them. */
const PolicyDocumentSchema = z.object({ Statement: z.unknown().optional() });

/** An Allow statement, with the action or the list of actions it names. */
const AllowStatementSchema = z.object({
  Effect: z.literal("Allow"),
  Action: z.union([z.string(), z.array(z.unknown())]),
});

/** The policy files that build writes for the gateway's role. */
const BUILD_POLICY_FILES: ReadonlySet<string> = new Set([BOX_BEDROCK_POLICY_FILE]);

/**
 * The actions that the Allow statements of the `.json` policy files of `policies` grant, and a
 * warning for each such file that does not exist, cannot be read, or is not a JSON object, whose
 * actions build then does not count. The policy files that build writes are not read: each one
 * counts for its own endpoint when it is listed (`boxGatewayIamWarnings`).
 */
function grantedActions(
  projectRoot: string,
  gateway: string,
  policies: readonly string[],
): { actions: string[]; warnings: string[] } {
  const actions: string[] = [];
  const warnings: string[] = [];
  for (const policy of policies) {
    if (!policy.endsWith(".json") || BUILD_POLICY_FILES.has(policy)) continue;
    const skipped = (why: string, fix: string) =>
      warnings.push(
        `${policy}, in additionalPolicies of the gateway '${gateway}', ${why}, so build cannot ` +
          `check the permissions it grants. ${fix}`,
      );
    let text: string;
    try {
      text = readFileSync(join(projectRoot, ...policy.split("/")), "utf8");
    } catch (error) {
      const code = error instanceof Error && "code" in error ? String(error.code) : undefined;
      if (code === "ENOENT") {
        skipped("does not exist", "Create it, or remove it from additionalPolicies.");
      } else {
        skipped(
          `cannot be read (${code ?? String(error)})`,
          "Make it readable, or remove it from additionalPolicies.",
        );
      }
      continue;
    }
    let document: unknown;
    try {
      document = JSON.parse(text);
    } catch (error) {
      skipped(
        `is not valid JSON (${error instanceof Error ? error.message : String(error)})`,
        "Correct the JSON.",
      );
      continue;
    }
    const policyDocument = PolicyDocumentSchema.safeParse(document);
    if (!policyDocument.success) {
      skipped("is not a JSON object", "Make it an IAM policy document.");
      continue;
    }
    const { Statement } = policyDocument.data;
    for (const statement of Array.isArray(Statement) ? Statement : [Statement]) {
      const allow = AllowStatementSchema.safeParse(statement);
      if (!allow.success) continue;
      const { Action } = allow.data;
      const named = Array.isArray(Action) ? Action : [Action];
      actions.push(...named.filter((action): action is string => typeof action === "string"));
    }
  }
  return { actions, warnings };
}

/** The command that a list of problems stops. */
type BoxNetworkCommand = "build" | "deploy" | "dev";

const STOPPED: Readonly<Record<BoxNetworkCommand, string>> = {
  build: "Build",
  deploy: "Deploy",
  dev: "Dev",
};

/**
 * One problem: where it is, or `profileFile` when it has no place, then what is wrong and how to
 * fix it.
 */
function failureLine(failure: BoxNetworkFailure, profileFile: string): string {
  return `${failure.place ?? profileFile}  ${failure.reason}`;
}

/**
 * The lines of `failures`, each once, in order of file, line, and column, as a compiler lists
 * them; failures at one place keep their order.
 */
function failureLines(failures: readonly BoxNetworkFailure[], profileFile: string): string[] {
  const key = (failure: BoxNetworkFailure) => {
    const place = failure.place ?? profileFile;
    const [, file = place, line = "0", column = "0"] = /^(.*?):(\d+):(\d+)$/.exec(place) ?? [];
    return { file, line: Number(line), column: Number(column) };
  };
  const sorted = failures
    .map((failure) => ({ failure, at: key(failure) }))
    .sort(
      (a, b) =>
        (a.at.file < b.at.file ? -1 : a.at.file > b.at.file ? 1 : 0) ||
        a.at.line - b.at.line ||
        a.at.column - b.at.column,
    );
  return unique(sorted.map(({ failure }) => failureLine(failure, profileFile)));
}

/** `Build stopped: 2 problems in the Box profile. Build wrote nothing from the Box profile.` */
function stoppedHeader(
  command: BoxNetworkCommand,
  count: number,
  failures: readonly BoxNetworkFailure[],
): string {
  const inSpec = (failure: BoxNetworkFailure) => failure.place?.startsWith("agentcore/") === true;
  const where = [
    failures.some((failure) => !inSpec(failure)) && "the Box profile",
    failures.some(inSpec) && "agentcore.json",
  ].filter(Boolean);
  return (
    `${STOPPED[command]} stopped: ${count} ${count === 1 ? "problem" : "problems"} in ` +
    `${where.join(" and ")}. ${STOPPED[command]} wrote nothing from the Box profile.`
  );
}

function unique(lines: readonly string[]): string[] {
  return [...new Set(lines)];
}

/**
 * The error text for the models that have failures: a header, then one line for each problem, in
 * order of place. With more than one box runtime, the problems of only some runtimes follow
 * `In runtime <name>:`.
 */
export function boxNetworkFailureMessage(
  networks: readonly BoxNetwork[],
  command: Exclude<BoxNetworkCommand, "dev">,
): string {
  const lines = networks.map((network) =>
    failureLines(network.failures, boxLocalProfileFile(network.runtime)),
  );
  const shared = lines[0]?.filter((line) => lines.every((own) => own.includes(line))) ?? [];
  const blocks: string[] = [];
  let count = shared.length;
  networks.forEach((network, index) => {
    const own = lines[index]!.filter((line) => !shared.includes(line));
    if (own.length === 0) return;
    count += own.length;
    blocks.push(`In runtime ${network.runtime}:`, ...own.map((line) => `  ${line}`));
  });
  const header = stoppedHeader(
    command,
    count,
    networks.flatMap((network) => network.failures),
  );
  return [header, ...shared, ...blocks].join("\n");
}
