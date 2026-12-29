import { createHandler } from "../../../router";
import { JsonRendererKey } from "../../../tui";
import type { Core } from "../../types";
import { coreOptsFromCtx } from "../../utils";
import { nameFlag, descriptionFlag } from "../flags";

export const createCreateRegistryHandler = (core: Core) =>
  createHandler({
    name: "create",
    description: "create an AWS Agent Registry",
    flags: [nameFlag, descriptionFlag],
    handle: async (ctx, flags) => {
      ctx
        .require(JsonRendererKey)
        .renderJson(
          await core.registry.create(
            { name: flags.name, description: flags.description },
            coreOptsFromCtx(ctx),
          ),
        );
    },
  });
