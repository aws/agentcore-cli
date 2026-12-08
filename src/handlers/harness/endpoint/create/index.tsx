import z from "zod";
import { createHandler, flag } from "../../../../router";
import type { Core } from "../../../types.tsx";
import { coreOptsFromCtx, parseTags, tagsFlag } from "../../../utils.tsx";
import { JsonRendererKey } from "../../../../tui";

import { harnessClientTokenFlag } from "../../mutationOptions";

export const createCreateEndpointHandler = (core: Core) =>
  createHandler({
    name: "create",
    description: "create a harness endpoint",
    flags: [
      harnessClientTokenFlag(),
      flag("id", "the ID of the harness", z.string().min(1).max(51)),
      flag("name", "the name of the endpoint", z.string().min(1)),
      flag(
        "target-version",
        "the harness version the endpoint points to (default latest)",
        z.string().optional(),
      ),
      tagsFlag(),
    ],
    handle: async (ctx, flags) => {
      const response = await core.harness.createHarnessEndpoint(
        {
          harnessId: flags["id"],
          clientToken: flags["client-token"],
          endpointName: flags["name"],
          targetVersion: flags["target-version"],
          tags: parseTags(flags["tags"]),
        },
        coreOptsFromCtx(ctx),
      );
      ctx.require(JsonRendererKey).renderJson(response);
    },
  });

export { HarnessCreateEndpointScreen } from "./screen.tsx";
