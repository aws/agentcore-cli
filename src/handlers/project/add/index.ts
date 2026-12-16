import { withProject, withTuiWhenInteractive, withV0ProjectGuard } from "../../../middleware/";
import { Router } from "../../../router";
import { renderTui } from "../../../tui";
import type { Core } from "../../types";
import { createAddConfigBundleHandler } from "./config-bundle";
import { createAddCredentialsHandler } from "./credentials";
import { createAddHarnessHandler } from "./harness";
import { createAddMemoryHandler } from "./memory";
import { createAddRuntimeHandler } from "./runtime";
import { createAddOnlineEvalHandler } from "./online-eval";
import { createAddEvaluatorHandler } from "./evaluator";
import { createAddGatewayHandler } from "./gateway";
import { createAddGatewayTargetHandler } from "./gateway-target";
import { createAddGatewayConnectorHandler } from "./gateway-connector";
import { createAddPolicyEngineHandler } from "./policy-engine";
import { createAddPolicyHandler } from "./policy";
import type { AddProjectResourceConfig } from "./types";
import { createAddPaymentConnectorHandler } from "./payment-connector";
import { createAddPaymentManagerHandler } from "./payment-manager";
import { createAddRuntimeEndpointHandler } from "./runtime-endpoint";
import { createAddTargetOverrideHandler } from "./target-override";

export function createAddProjectResourceHandler(
  config: AddProjectResourceConfig,
  core: Core,
): Router {
  // Only resources with a wizard of their own appear in the add menu.
  const projectAdd = new Router("add", "add project resources").supportedTuiCommands(
    "runtime",
    "runtime-endpoint",
    "memory",
    "gateway",
    "gateway-target",
    "gateway-connector",
    "online-eval",
    "harness",
    "config-bundle",
    "policy-engine",
    "policy",
    "payment-manager",
    "payment-connector",
    "evaluator",
    "credentials",
  );
  projectAdd.default(renderTui(core, config.io));
  // withV0ProjectGuard first to validate project version, then withProject.
  // A resource added outside a project gets the CLI's own not-found guidance,
  // and the resolved project seeds the wizard through ProjectKey.
  // withTuiWhenInteractive then opens that wizard for a bare `add <resource>`
  // on a TTY; it is inert for a resource declared command-line only above,
  // and for flags, --json and non-TTY runs.
  projectAdd.use(
    withV0ProjectGuard(),
    withProject({ projectManager: config.projectManager, cwd: process.cwd() }),
    withTuiWhenInteractive(core, config.io),
  );
  // Grouped like the top-level resources: harness, runtime, gateway, identity,
  // memory, eval, then payment. Registration order is menu and --help order.
  projectAdd.handler(createAddHarnessHandler(config));
  projectAdd.handler(createAddRuntimeHandler(config));
  projectAdd.handler(createAddRuntimeEndpointHandler(config));
  projectAdd.handler(createAddGatewayHandler(config));
  projectAdd.handler(createAddGatewayTargetHandler(config));
  projectAdd.handler(createAddGatewayConnectorHandler(config));
  projectAdd.handler(createAddPolicyEngineHandler(config));
  projectAdd.handler(createAddPolicyHandler(config));
  projectAdd.handler(createAddCredentialsHandler(config, core));
  projectAdd.handler(createAddMemoryHandler(config));
  projectAdd.handler(createAddEvaluatorHandler(config, core));
  projectAdd.handler(createAddOnlineEvalHandler(config));
  projectAdd.handler(createAddConfigBundleHandler(config));
  projectAdd.handler(createAddPaymentManagerHandler(config));
  projectAdd.handler(createAddPaymentConnectorHandler(config));
  // Not a resource: values of resources above that one deployment target replaces.
  projectAdd.handler(createAddTargetOverrideHandler(config));
  return projectAdd;
}
