import { createHandler } from "../../../router";
import { JsonRendererKey } from "../../../tui";
import type { Core } from "../../types";
import { coreOptsFromCtx } from "../../utils";
import { registryId, recordId } from "../flags";

export const createSubmitRegistryHandler = (core: Core) =>
  createHandler({
    name: "submit",
    description: "submit a draft record for approval",
    flags: [registryId, recordId],
    handle: async (ctx, flags) => {
      ctx
        .require(JsonRendererKey)
        .renderJson(
          await core.registry.submit(
            { registryId: flags["registry-id"], recordId: flags["record-id"] },
            coreOptsFromCtx(ctx),
          ),
        );
    },
  });
