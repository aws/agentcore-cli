import { createHandler } from "../../../../router";
import { JsonRendererKey } from "../../../../tui";
import type { Core } from "../../../types";
import { coreOptsFromCtx } from "../../../utils";
import { PaymentIntentScope, intentIdFlag, optionalClientTokenFlag } from "../input";

export const createCancelPaymentIntentHandler = (core: Core) =>
  createHandler({
    name: "cancel",
    description: "cancel a payment intent",
    flags: [...PaymentIntentScope.flags, intentIdFlag, optionalClientTokenFlag],
    handle: async (ctx, flags) => {
      const request = {
        ...PaymentIntentScope.fromFlags(flags),
        paymentIntentId: flags["intent-id"],
        ...(flags["client-token"] !== undefined && { clientToken: flags["client-token"] }),
      };
      ctx
        .require(JsonRendererKey)
        .renderJson(await core.payment.cancelPaymentIntent(request, coreOptsFromCtx(ctx)));
    },
  });
