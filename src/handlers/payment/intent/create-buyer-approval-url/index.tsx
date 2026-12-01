import z from "zod";
import { createHandler, flag } from "../../../../router";
import { JsonRendererKey } from "../../../../tui";
import type { Core } from "../../../types";
import { coreOptsFromCtx } from "../../../utils";
import { PaymentIntentScope, intentIdFlag, optionalClientTokenFlag } from "../input";

export const createCreateBuyerApprovalUrlHandler = (core: Core) =>
  createHandler({
    name: "create-buyer-approval-url",
    description: "create an approval URL for delivery to the buyer UI",
    flags: [
      ...PaymentIntentScope.flags,
      intentIdFlag,
      flag(
        "parent-origin",
        "the exact origin allowed to embed the buyer approval widget",
        z
          .string()
          .url()
          .refine((value) => {
            try {
              const url = new URL(value);
              return ["https:", "http:"].includes(url.protocol) && value === url.origin;
            } catch {
              return false;
            }
          }, "must be an exact HTTP(S) origin"),
      ),
      optionalClientTokenFlag,
    ],
    handle: async (ctx, flags) => {
      const request = {
        ...PaymentIntentScope.fromFlags(flags),
        paymentIntentId: flags["intent-id"],
        parentOrigin: flags["parent-origin"],
        ...(flags["client-token"] !== undefined && { clientToken: flags["client-token"] }),
      };
      ctx
        .require(JsonRendererKey)
        .renderJson(await core.payment.createBuyerApprovalUrl(request, coreOptsFromCtx(ctx)));
    },
  });
