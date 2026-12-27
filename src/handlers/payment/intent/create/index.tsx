import z from "zod";
import type { AppIO } from "../../../../io";
import { createHandler, flag } from "../../../../router";
import { JsonRendererKey } from "../../../../tui";
import type { Core } from "../../../types";
import { coreOptsFromCtx } from "../../../utils";
import {
  PaymentIntentScope,
  optionalClientTokenFlag,
  PaymentIntentSources,
  CheckoutDetailsSchema,
} from "../input";

export const createCreatePaymentIntentHandler = (core: Core, io: AppIO) =>
  createHandler({
    name: "create",
    description: "create a merchant payment intent",
    flags: [
      ...PaymentIntentScope.flags,
      flag("connector-id", "the payment connector ID", z.string().trim().min(1)),
      flag("capture-strategy", "INSTANT, FUTURE or SETUP", z.enum(["INSTANT", "FUTURE", "SETUP"])),
      flag(
        "checkout-details",
        "checkout JSON object, file://<path>, or '-' for stdin",
        z.string(),
        { sensitive: true },
      ),
      optionalClientTokenFlag,
    ],
    handle: async (ctx, flags) => {
      const request = {
        ...PaymentIntentScope.fromFlags(flags),
        paymentConnectorId: flags["connector-id"],
        captureStrategy: flags["capture-strategy"],
        checkoutDetails: await new PaymentIntentSources(io).json(
          "checkout-details",
          flags["checkout-details"],
          CheckoutDetailsSchema,
        ),
        ...(flags["client-token"] !== undefined && { clientToken: flags["client-token"] }),
      };
      ctx
        .require(JsonRendererKey)
        .renderJson(await core.payment.createPaymentIntent(request, coreOptsFromCtx(ctx)));
    },
  });
