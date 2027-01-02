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
    // agreementAvailability is not read: Bedrock answers NOT_AVAILABLE there for models it
    // reports as authorized and entitled. regionAvailability is not read either: it is about
    // where the model is hosted, which is a different failure from the account's access.
    return (
      availability.authorizationStatus !== "NOT_AUTHORIZED" &&
      availability.entitlementAvailability !== "NOT_AVAILABLE"
    );
  }
}
