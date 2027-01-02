import { GetFoundationModelAvailabilityCommand } from "@aws-sdk/client-bedrock";
import type { CoreBedrockModelClient } from "../handlers/project/types";
import type { AwsClients, CoreOptions } from "./types";
import { toClientConfig } from "./utils";

export class BedrockModelClient implements CoreBedrockModelClient {
  constructor(private readonly clients: AwsClients) {}

  async hasModelAccess(
    modelId: string,
    options: CoreOptions,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const availability = await this.clients
      .bedrock(toClientConfig(options))
      .send(new GetFoundationModelAvailabilityCommand({ modelId }), { abortSignal: signal });
    // Only an explicit refusal counts, since a false warning costs more than a missed one.
    // The Bedrock user guide says an agreement that is PENDING or in ERROR makes an invoke fail
    // with AccessDeniedException. NOT_AVAILABLE is deliberately not a refusal: Bedrock creates
    // the agreement on an account's first invoke, so it does not say that invoke will fail. It
    // is also what Bedrock answers for a model it refuses the account ("not available for this
    // account"), with every other field reading as access, so that refusal goes unwarned.
    // regionAvailability is not read: it is about where the model is hosted, which is a
    // different failure from the account's access.
    const agreement = availability.agreementAvailability?.status;
    return (
      availability.authorizationStatus !== "NOT_AUTHORIZED" &&
      availability.entitlementAvailability !== "NOT_AVAILABLE" &&
      agreement !== "PENDING" &&
      agreement !== "ERROR"
    );
  }
}
