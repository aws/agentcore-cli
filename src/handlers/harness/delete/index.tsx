import z from "zod";
import { createHandler, flag } from "../../../router";
import type { Core } from "../../types.tsx";
import { coreOptsFromCtx } from "../../utils.tsx";
import { JsonRendererKey } from "../../../tui";

import { harnessClientTokenFlag } from "../mutationOptions";

export const createDeleteHarnessHandler = (core: Core) =>
  createHandler({
    name: "delete",
    description: "delete a harness",
    flags: [
      harnessClientTokenFlag(),
      flag("id", "the ID of the harness to delete", z.string().min(1).max(51)),
      flag(
        "delete-managed-memory",
        "whether to also delete the managed Memory (default true; pass false to keep it)",
        z.enum(["true", "false"]).optional(),
      ),
    ],
    handle: async (ctx, flags) => {
      const response = await core.harness.deleteHarness(
        {
          harnessId: flags["id"],
          clientToken: flags["client-token"],
          deleteManagedMemory:
            flags["delete-managed-memory"] === undefined
              ? undefined
              : flags["delete-managed-memory"] === "true",
        },
        coreOptsFromCtx(ctx),
      );
      ctx.require(JsonRendererKey).renderJson(response);
    },
  });

export { HarnessDeleteScreen } from "./screen.tsx";
