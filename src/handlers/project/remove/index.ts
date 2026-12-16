import { createInterface } from "node:readline/promises";
import {
  argument,
  createHandler,
  flag,
  ProjectKey,
  type Context,
  type Middleware,
} from "../../../router";
import { InputValidationError, UserCancellationError } from "../../../errors";
import z from "zod";
import type { AppIO } from "../../../io";
import { ENV_LOCAL_RELATIVE_PATH } from "../../../core/project/envLocal";
import { JsonKey } from "../../keys";
import { renderResult } from "../../utils";
import type { Project, ProjectManager, RemoveResourceInput } from "../types";
import {
  OVERRIDABLE_RUNTIME_FIELDS,
  type OverridableRuntimeField,
} from "../../../projectSchemas/target-overrides";
import {
  projectMutationResource,
  projectReference,
  type ProjectMutationResult,
  type TargetOverrideMutationResult,
} from "../output";
import {
  APP_CODE_RETAINED_NOTICE,
  boundGatewayLines,
  removedTargetOverrideLines,
  shouldShowAppCodeNotice,
} from "./notice";

type RemoveProjectResourceConfig = {
  projectManager: ProjectManager;
  io: AppIO;
  middlewares?: Middleware[];
};

export const createRemoveProjectHandler = (config: RemoveProjectResourceConfig) =>
  createHandler({
    name: "remove",
    description: "remove a resource from the project",
    middlewares: config.middlewares,
    flags: [
      flag("name", "name of the resource to remove", z.string().min(1).optional()),
      flag("gateway", "name of the parent Gateway for a Target", z.string().min(1).optional()),
      flag("engine", "name of the parent Policy Engine for a Policy", z.string().min(1).optional()),
      flag(
        "manager",
        "name of the parent payment manager for a connector",
        z.string().min(1).optional(),
      ),
      flag(
        "runtime",
        "name of the parent runtime for a runtime-endpoint, or the runtime of a target-override",
        z.string().min(1).optional(),
      ),
      flag("target", "the deployment target of a target-override", z.string().min(1).optional()),
      flag(
        "field",
        "remove only this field of a target-override: tags, or with --runtime, any of " +
          OVERRIDABLE_RUNTIME_FIELDS.join(", "),
        z.enum(OVERRIDABLE_RUNTIME_FIELDS).optional(),
      ),
      flag(
        "yes",
        "skip the confirmation prompt when removing all resources",
        z.boolean().default(false),
      ),
    ],
    arguments: [
      argument(
        "resource",
        "type of resource to remove ('all' empties every resource collection)",
        z
          .enum([
            "harness",
            "runtime",
            "credential",
            "config-bundle",
            "online-eval",
            "memory",
            "evaluator",
            "gateway",
            "gateway-target",
            "gateway-connector",
            "policy-engine",
            "policy",
            "payment-manager",
            "payment-connector",
            "runtime-endpoint",
            "target-override",
            "all",
          ])
          .optional(),
      ),
    ],
    handle: async (ctx, flags, args) => {
      const resource = args["resource"];
      if (!resource) throw new InputValidationError(`resource argument is required to remove`);

      if (flags.gateway && resource !== "gateway-target" && resource !== "gateway-connector") {
        throw new InputValidationError(
          `--gateway is valid only when removing a gateway-target or gateway-connector`,
        );
      }
      if (flags.engine && resource !== "policy") {
        throw new InputValidationError(`--engine is valid only when removing a policy`);
      }
      if (flags.manager && resource !== "payment-connector") {
        throw new InputValidationError(`--manager is valid only when removing a payment-connector`);
      }
      if (flags.runtime && resource !== "runtime-endpoint" && resource !== "target-override") {
        throw new InputValidationError(
          `--runtime is valid only when removing a runtime-endpoint or target-override`,
        );
      }
      for (const name of ["target", "field"] as const) {
        if (flags[name] && resource !== "target-override") {
          throw new InputValidationError(`--${name} is valid only when removing a target-override`);
        }
      }

      const project = ctx.require(ProjectKey);

      if (resource === "target-override") {
        await removeTargetOverride(ctx, config, project, flags);
        return;
      }

      if (resource === "all") {
        if (flags.name) {
          throw new InputValidationError(`--name is not valid when removing all resources`);
        }
        await confirmRemoveAll(config.io, ctx.require(JsonKey), flags.yes, project.name);
        const result = await config.projectManager.removeAllResources(project);
        reportEnvCleanup(config.io, result.removedEnvKeys);
        renderResult<ProjectMutationResult>(
          ctx,
          {
            operation: "remove",
            project: projectReference(result.project),
            resource: { type: "all" },
            removedEnvironmentKeys: result.removedEnvKeys,
            removedTargetOverrides: result.removedTargetOverrides,
          },
          () => {
            config.io.stderr.write("removed all resources from project\n");
            for (const line of removedTargetOverrideLines(result.removedTargetOverrides)) {
              config.io.stderr.write(`${line}\n`);
            }
            config.io.stderr.write(`${APP_CODE_RETAINED_NOTICE}\n`);
          },
        );
        return;
      }

      const name = flags["name"];
      if (!name) throw new InputValidationError(`--name is required option`);

      let input: RemoveResourceInput;
      if (resource === "gateway-target" || resource === "gateway-connector") {
        if (!flags.gateway) {
          throw new InputValidationError(`--gateway is required option`);
        }
        input = {
          resourceType: "gateway-target",
          gatewayName: flags.gateway,
          name,
        };
      } else if (resource === "policy") {
        input = {
          resourceType: "policy",
          engineName: flags.engine,
          name,
        };
      } else if (resource === "payment-connector") {
        if (!flags.manager) {
          throw new InputValidationError(`--manager is required option`);
        }
        input = {
          resourceType: "payment-connector",
          managerName: flags.manager,
          name,
        };
      } else if (resource === "runtime-endpoint") {
        if (!flags.runtime) {
          throw new InputValidationError(`--runtime is required option`);
        }
        input = {
          resourceType: "runtime-endpoint",
          runtimeName: flags.runtime,
          name,
        };
      } else {
        input = {
          resourceType: resource,
          name,
        };
      }

      const result = await config.projectManager.removeResource(project, input);
      reportEnvCleanup(config.io, result.removedEnvKeys);
      const showAppCodeNotice = shouldShowAppCodeNotice(resource);
      renderResult<ProjectMutationResult>(
        ctx,
        {
          operation: "remove",
          project: projectReference(result.project),
          resource: projectMutationResource(resource, name, result.removedResource),
          removedEnvironmentKeys: result.removedEnvKeys,
          ...(resource === "runtime" && {
            removedGateways: result.removedGateways,
            removedTargetOverrides: result.removedTargetOverrides,
          }),
        },
        () => {
          config.io.stderr.write(`removed ${resource} with name '${name}' from project\n`);
          for (const line of boundGatewayLines(name, result.removedGateways)) {
            config.io.stderr.write(`${line}\n`);
          }
          for (const line of removedTargetOverrideLines(result.removedTargetOverrides)) {
            config.io.stderr.write(`${line}\n`);
          }
          if (showAppCodeNotice) {
            config.io.stderr.write(`${APP_CODE_RETAINED_NOTICE}\n`);
          }
          for (const notice of result.notices ?? []) {
            config.io.stderr.write(`Warning: ${notice}\n`);
          }
        },
      );
    },
  });

async function removeTargetOverride(
  ctx: Context,
  config: RemoveProjectResourceConfig,
  project: Project,
  flags: { name?: string; target?: string; runtime?: string; field?: OverridableRuntimeField },
): Promise<void> {
  if (flags.name) {
    throw new InputValidationError(
      `--name is not valid when removing a target-override; use --target and --runtime`,
    );
  }
  if (!flags.target) throw new InputValidationError(`required option '--target' not specified`);
  const result = await config.projectManager.removeTargetOverride(project, {
    target: flags.target,
    runtime: flags.runtime,
    field: flags.field,
  });
  const notes = result.notices.map((notice) => `Warning: ${notice}`);
  renderResult<TargetOverrideMutationResult>(
    ctx,
    {
      operation: "remove",
      project: projectReference(result.project),
      targetOverride: {
        target: flags.target,
        ...(flags.runtime !== undefined && { runtime: flags.runtime }),
        ...(flags.field !== undefined && { field: flags.field }),
      },
      ...(result.override !== undefined && { override: result.override }),
      ...(notes.length > 0 && { notes }),
    },
    () => {
      const what =
        flags.runtime !== undefined
          ? `${flags.field ?? "the override"} of runtime '${flags.runtime}'`
          : flags.field !== undefined
            ? "project tags"
            : "every override";
      config.io.stderr.write(
        `removed ${what} for target '${flags.target}' in project '${project.name}'\n`,
      );
      for (const note of notes) config.io.stderr.write(`${note}\n`);
    },
  );
}

function reportEnvCleanup(io: AppIO, removedEnvKeys: string[]): void {
  for (const key of removedEnvKeys) {
    io.stderr.write(`removed '${key}' from ${ENV_LOCAL_RELATIVE_PATH}\n`);
  }
}

// Mirrors the deploy handler's teardown confirmation: --yes bypasses the
// prompt, a non-interactive session fails rather than proceeding, and a
// decline (or SIGINT) raises UserCancellationError.
async function confirmRemoveAll(
  io: AppIO,
  jsonOutput: boolean,
  confirmed: boolean,
  projectName: string,
): Promise<void> {
  if (confirmed) return;
  const canPrompt = !jsonOutput && io.stdin.isTTY && io.stdout.isTTY && io.stderr.isTTY;
  if (!canPrompt) {
    throw new InputValidationError(
      `removing all resources is destructive; re-run with --yes to confirm non-interactively`,
    );
  }
  if (!(await promptForRemoveAll(io, projectName))) {
    throw new UserCancellationError();
  }
}

async function promptForRemoveAll(io: AppIO, projectName: string): Promise<boolean> {
  const readline = createInterface({ input: io.stdin, output: io.stderr });
  try {
    const cancelled = new Promise<never>((_resolve, reject) => {
      const cancel = () => reject(new UserCancellationError());
      readline.once("SIGINT", cancel);
      readline.once("close", cancel);
    });
    const answer = await Promise.race([
      readline.question(
        `Remove every resource from project '${projectName}'?\n` +
          `This empties each resource collection in agentcore.json; code under app/ is kept. (y/N) `,
      ),
      cancelled,
    ]);
    return /^(?:y|yes)$/i.test(answer.trim());
  } finally {
    readline.close();
  }
}
