import z from "zod";
import type { AppIO } from "../../../../io";
import { createHandler, flag } from "../../../../router";
import { JsonRendererKey } from "../../../../tui";
import type { Core } from "../../../types";
import { coreOptsFromCtx } from "../../../utils";
import {
  PaymentIntentScope,
  intentIdFlag,
  PaymentIntentSources,
  PaymentIntentAmountSchema,
  ClientTokenSchema,
} from "../input";

export const createCapturePaymentIntentHandler = (core: Core, io: AppIO) =>
  createHandler({
    name: "capture",
    description: "capture authorized funds using developer/backend credentials",
    flags: [
      ...PaymentIntentScope.flags,
      intentIdFlag,
      flag(
        "capture-amount",
        "optional amount JSON object, file://<path>, or stdin '-' (omitted: remainder)",
        z.string().optional(),
        { sensitive: true },
      ),
      flag(
        "client-token",
        "caller-owned capture token (33-256 letters, digits or hyphens); reuse on retries, new token requests a new capture",
        ClientTokenSchema,
        { sensitive: true },
      ),
    ],
    handle: async (ctx, flags) => {
      const request = {
        ...PaymentIntentScope.fromFlags(flags),
        paymentIntentId: flags["intent-id"],
        ...(flags["capture-amount"] !== undefined && {
          captureAmount: await new PaymentIntentSources(io).json(
            "capture-amount",
            flags["capture-amount"],
            PaymentIntentAmountSchema,
          ),
        }),
        clientToken: flags["client-token"],
      };
      ctx
        .require(JsonRendererKey)
        .renderJson(await core.payment.capturePaymentIntent(request, coreOptsFromCtx(ctx)));
    },
  });
