import z from "zod";
import { createHandler, flag } from "../../../../router";
import { JsonRendererKey } from "../../../../tui";
import type { Core } from "../../../types";
import { coreOptsFromCtx } from "../../../utils";
import type { GetPaymentIntentInput } from "../../types";

export const createGetPaymentIntentHandler = (core: Core) =>
  createHandler({
    name: "get",
    description: "get a payment intent by id",
    flags: [
      flag("manager-id", "the parent payment manager ID", z.string().min(1)),
      flag("intent-id", "the payment intent ID", z.string().min(1)),
      flag(
        "user-id",
        "the application user ID associated with the intent",
        z.string().trim().min(1),
      ),
      flag(
        "agent-name",
        "optional observability label, not an agent selector",
        z.string().optional(),
      ),
    ],
    handle: async (ctx, flags) => {
      const request: GetPaymentIntentInput = {
        managerId: flags["manager-id"],
        userId: flags["user-id"],
        paymentIntentId: flags["intent-id"],
        ...(flags["agent-name"] ? { agentName: flags["agent-name"] } : {}),
      };

      ctx
        .require(JsonRendererKey)
        .renderJson(await core.payment.getPaymentIntent(request, coreOptsFromCtx(ctx)));
    },
  });
