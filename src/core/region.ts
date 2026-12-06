import { homedir } from "node:os";
import { join } from "node:path";
import { readTextFile } from "../io";

// DEFAULT_REGION is the final fallback when no region is configured anywhere.
export const DEFAULT_REGION = "us-east-1";

/**
 * Reads the `region` setting for the active profile from the shared AWS config
 * file (~/.aws/config, or $AWS_CONFIG_FILE). The active profile is $AWS_PROFILE,
 * else "default". AWS_CONFIG_FILE, AWS_PROFILE and the home folder (HOME, or
 * USERPROFILE on Windows) come from `env`. Returns undefined if the file,
 * profile, or setting is absent — never throws.
 */
export async function regionFromConfigFile(
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
  const home = env.HOME || env.USERPROFILE || homedir();
  const path = env.AWS_CONFIG_FILE || join(home, ".aws", "config");
  let text: string;
  try {
    text = await readTextFile(path);
  } catch {
    return undefined; // no config file
  }

  // In ~/.aws/config the default profile is "[default]" and named profiles are
  // "[profile name]". The SDK also reads "[profile default]" as the default
  // profile, and when both are present it uses "[profile default]" alone, so the
  // candidates are listed in the SDK's order of preference.
  const profile = env.AWS_PROFILE || "default";
  const wanted = profile === "default" ? ["profile default", "default"] : [`profile ${profile}`];

  const regions = new Map<string, string | undefined>();
  let section: string | undefined;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/(^|\s)[#;].*$/, "").trim();
    if (line.startsWith("[") && line.endsWith("]")) {
      const name = line.slice(1, -1).trim();
      section = wanted.includes(name) ? name : undefined;
      if (section !== undefined && !regions.has(section)) regions.set(section, undefined);
      continue;
    }
    if (section !== undefined && regions.get(section) === undefined) {
      const value = /^region\s*=\s*(.*)$/.exec(line)?.[1]?.trim();
      if (value) regions.set(section, value);
    }
  }
  const found = wanted.find((name) => regions.has(name));
  return found === undefined ? undefined : regions.get(found);
}

/**
 * Picks the effective AWS region: an explicit --region value, then
 * AWS_REGION / AWS_DEFAULT_REGION, then the shared config file, finally
 * DEFAULT_REGION. The variables and the config file come from `env`. It always
 * resolves to a value.
 */
export async function resolveRegion(
  flagRegion: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  return (
    flagRegion ||
    env.AWS_REGION ||
    env.AWS_DEFAULT_REGION ||
    (await regionFromConfigFile(env)) ||
    DEFAULT_REGION
  );
}

/**
 * Best-effort extraction of a `--region <value>` / `--region=<value>` argument
 * from raw argv, for callers that run outside the command router (telemetry).
 * Not a full argv parser: a literal "--region" appearing as another flag's
 * value can mislead it, which is acceptable for its only consumer — the China
 * telemetry gate, where a wrong match can only disable telemetry, never enable
 * it.
 */
export function regionFlagFromArgv(argv: readonly string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--region") return argv[i + 1];
    if (arg.startsWith("--region=")) return arg.slice("--region=".length);
  }
  return undefined;
}
