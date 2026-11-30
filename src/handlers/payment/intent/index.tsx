import type { AppIO } from "../../../io";
import { Router } from "../../../router";
import type { Core } from "../../types";
import { createGetPaymentIntentHandler } from "./get";

import { createCreatePaymentIntentHandler } from "./create";
import { createCreateBuyerApprovalUrlHandler } from "./create-buyer-approval-url";
import { createInitiatePaymentIntentHandler } from "./initiate";
import { createAuthorizePaymentIntentHandler } from "./authorize";
import { createCapturePaymentIntentHandler } from "./capture";
import { createCancelPaymentIntentHandler } from "./cancel";

export function createPaymentIntentHandler(core: Core, io: AppIO): Router {
  return new Router("intent", "create, inspect and manage payment intents")
    .supportedTuiCommands()
    .handler(createCreatePaymentIntentHandler(core, io))
    .handler(createGetPaymentIntentHandler(core))
    .handler(createCreateBuyerApprovalUrlHandler(core))
    .handler(createInitiatePaymentIntentHandler(core))
    .handler(createAuthorizePaymentIntentHandler(core, io))
    .handler(createCapturePaymentIntentHandler(core, io))
    .handler(createCancelPaymentIntentHandler(core));
}
