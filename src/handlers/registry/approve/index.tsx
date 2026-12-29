import z from "zod";
import { createHandler, flag } from "../../../router";
import { JsonRendererKey } from "../../../tui";
import type { Core } from "../../types";
import { coreOptsFromCtx } from "../../utils";
import { registryId, recordId } from "../flags";

export const createApproveRegistryHandler = (core: Core) =>
  createHandler({
    name: "approve",
    description: "approve a pending record",
    flags: [registryId, recordId, flag("reason", "reason for approval", z.string().trim().min(1))],
    handle: async (ctx, flags) => {
      ctx.require(JsonRendererKey).renderJson(
        await core.registry.approve(
          {
            registryId: flags["registry-id"],
            recordId: flags["record-id"],
            statusReason: flags.reason,
          },
          coreOptsFromCtx(ctx),
        ),
      );
    },
  });
