import z from "zod";
import type { AppIO } from "../../../../io";
import { createHandler, flag } from "../../../../router";
import { JsonRendererKey } from "../../../../tui";
import type { Core } from "../../../types";
import { coreOptsFromCtx } from "../../../utils";
import {
  PaymentIntentScope,
  intentIdFlag,
  optionalClientTokenFlag,
  PaymentIntentSources,
} from "../input";

export const createAuthorizePaymentIntentHandler = (core: Core, io: AppIO) =>
  createHandler({
    name: "authorize",
    description: "authorize an initiated intent using developer/backend credentials",
    flags: [
      ...PaymentIntentScope.flags,
      intentIdFlag,
      flag(
        "partner-callback-result",
        "sensitive partner callback from file://<path> or stdin '-'",
        z.string().optional(),
        { sensitive: true },
      ),
      optionalClientTokenFlag,
    ],
    handle: async (ctx, flags) => {
      const request = {
        ...PaymentIntentScope.fromFlags(flags),
        paymentIntentId: flags["intent-id"],
        partnerCallbackResult: await new PaymentIntentSources(io).callback(
          flags["partner-callback-result"],
        ),
        ...(flags["client-token"] !== undefined && { clientToken: flags["client-token"] }),
      };
      ctx
        .require(JsonRendererKey)
        .renderJson(await core.payment.authorizePaymentIntent(request, coreOptsFromCtx(ctx)));
    },
  });
