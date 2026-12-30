import { createHandler } from "../../../router";
import { JsonRendererKey } from "../../../tui";
import type { Core } from "../../types";
import { coreOptsFromCtx } from "../../utils";
import { registryId, pagination } from "../flags";

export const createListRegistryHandler = (core: Core) =>
  createHandler({
    name: "list",
    description: "list registry records and their review status",
    flags: [registryId, ...pagination],
    handle: async (ctx, flags) => {
      ctx.require(JsonRendererKey).renderJson(
        await core.registry.list(
          {
            registryId: flags["registry-id"],
            maxResults: flags["max-results"],
            nextToken: flags["next-token"],
          },
          coreOptsFromCtx(ctx),
        ),
      );
    },
  });
