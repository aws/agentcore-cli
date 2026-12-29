import type { AppIO } from "../../io";
import { Router } from "../../router";
import { createHelpDefault } from "../help";
import type { Core } from "../types";
import { createCreateRegistryHandler } from "./create";
import { createAddRegistryHandler } from "./add";
import { createSubmitRegistryHandler } from "./submit";
import { createApproveRegistryHandler } from "./approve";
import { createListRegistryHandler } from "./list";
import { createSearchRegistryHandler } from "./search";

export function createRegistryHandler(core: Core, io: AppIO): Router {
  return new Router("registry", "create registries and manage or discover records")
    .default(createHelpDefault(io))
    .handler(createCreateRegistryHandler(core))
    .handler(createAddRegistryHandler(core, io))
    .handler(createSubmitRegistryHandler(core))
    .handler(createApproveRegistryHandler(core))
    .handler(createListRegistryHandler(core))
    .handler(createSearchRegistryHandler(core));
}
