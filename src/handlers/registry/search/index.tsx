import z from "zod";
import { createHandler, flag } from "../../../router";
import { JsonRendererKey } from "../../../tui";
import type { Core } from "../../types";
import { coreOptsFromCtx } from "../../utils";
import { registryId, pagination } from "../flags";

export const createSearchRegistryHandler = (core: Core) =>
  createHandler({
    name: "search",
    description: "search discoverable records in a registry",
    flags: [registryId, flag("query", "search terms", z.string().trim().min(1)), ...pagination],
    handle: async (ctx, flags) => {
      ctx.require(JsonRendererKey).renderJson(
        await core.registry.search(
          {
            registryIds: [flags["registry-id"]],
            searchQuery: flags.query,
            maxResults: flags["max-results"],
            nextToken: flags["next-token"],
          },
          coreOptsFromCtx(ctx),
        ),
      );
    },
  });
