import { ServiceException } from "@smithy/core/client";
import {
  GetPaymentConnectorCommand,
  GetPaymentManagerCommand,
  ListPaymentConnectorsCommand,
  ListPaymentManagersCommand,
  RotatePaymentConnectorCredentialsCommand,
  type GetPaymentConnectorResponse,
  type GetPaymentManagerResponse,
  type ListPaymentConnectorsResponse,
  type ListPaymentManagersResponse,
  type RotatePaymentConnectorCredentialsRequest,
  type RotatePaymentConnectorCredentialsResponse,
} from "@aws-sdk/client-bedrock-agentcore-control";
import {
  GetPaymentInstrumentBalanceCommand,
  GetPaymentInstrumentCommand,
  CreatePaymentIntentCommand,
  type CreatePaymentIntentResponse,
  CreateBuyerApprovalUrlCommand,
  type CreateBuyerApprovalUrlResponse,
  InitiatePaymentIntentCommand,
  type InitiatePaymentIntentResponse,
  AuthorizePaymentIntentCommand,
  type AuthorizePaymentIntentResponse,
  CapturePaymentIntentCommand,
  type CapturePaymentIntentResponse,
  CancelPaymentIntentCommand,
  type CancelPaymentIntentResponse,
  GetPaymentIntentCommand,
  type GetPaymentIntentResponse,
  GetPaymentSessionCommand,
  ListPaymentInstrumentsCommand,
  ListPaymentSessionsCommand,
  type BedrockAgentCoreClient,
  type GetPaymentInstrumentResponse,
  type GetPaymentInstrumentBalanceResponse,
  type GetPaymentSessionResponse,
  type ListPaymentInstrumentsResponse,
  type ListPaymentSessionsResponse,
} from "@aws-sdk/client-bedrock-agentcore";
import {
  AgentCoreCLIError,
  ERROR_SOURCE,
  InputValidationError,
  MalformedServiceResponseError,
} from "../errors";
import type {
  CorePaymentClient,
  CreatePaymentIntentInput,
  CreateBuyerApprovalUrlInput,
  InitiatePaymentIntentInput,
  AuthorizePaymentIntentInput,
  CapturePaymentIntentInput,
  CancelPaymentIntentInput,
  GetPaymentIntentInput,
  GetPaymentSessionInput,
  ListPaymentSessionsInput,
  GetPaymentInstrumentInput,
  GetPaymentInstrumentBalanceInput,
  ListPaymentInstrumentsInput,
} from "../handlers/payment/types";
import type { AwsClients, CoreOptions } from "./types";
import { toClientConfig } from "./utils";

// PaymentClient implements the payment-facing operations on top of the shared
// AWS clients provided by CoreClient. Managers and connectors live on the control
// plane; sessions and instruments on the data plane.
export class PaymentClient implements CorePaymentClient {
  constructor(private readonly clients: Pick<AwsClients, "control" | "data">) {}

  // ─── payment managers ───────────────────────────────────────────────────────

  async getPaymentManager(id: string, options: CoreOptions): Promise<GetPaymentManagerResponse> {
    return this.clients
      .control(toClientConfig(options))
      .send(new GetPaymentManagerCommand({ paymentManagerId: id }));
  }

  async listPaymentManagers(
    nextToken: string | undefined,
    maxResults: number | undefined,
    options: CoreOptions,
  ): Promise<ListPaymentManagersResponse> {
    return this.clients
      .control(toClientConfig(options))
      .send(new ListPaymentManagersCommand({ nextToken, maxResults }));
  }

  // ─── payment connectors ─────────────────────────────────────────────────────

  async getPaymentConnector(
    managerId: string,
    connectorId: string,
    options: CoreOptions,
  ): Promise<GetPaymentConnectorResponse> {
    return this.clients.control(toClientConfig(options)).send(
      new GetPaymentConnectorCommand({
        paymentManagerId: managerId,
        paymentConnectorId: connectorId,
      }),
    );
  }

  async listPaymentConnectors(
    managerId: string,
    nextToken: string | undefined,
    maxResults: number | undefined,
    options: CoreOptions,
  ): Promise<ListPaymentConnectorsResponse> {
    return this.clients
      .control(toClientConfig(options))
      .send(
        new ListPaymentConnectorsCommand({ paymentManagerId: managerId, nextToken, maxResults }),
      );
  }

  async rotatePaymentConnectorCredentials(
    request: RotatePaymentConnectorCredentialsRequest,
    options: CoreOptions,
  ): Promise<RotatePaymentConnectorCredentialsResponse> {
    return this.clients
      .control(toClientConfig(options))
      .send(new RotatePaymentConnectorCredentialsCommand(request));
  }

  // ─── payment sessions (data plane) ──────────────────────────────────────────

  async createPaymentIntent(
    input: CreatePaymentIntentInput,
    options: CoreOptions,
  ): Promise<CreatePaymentIntentResponse> {
    if (!input.userId?.trim())
      throw new InputValidationError("Payment intent requires a nonempty buyer user ID");
    const { managerId, ...request } = input;
    return this.withPaymentManagerArn(managerId, options, (data, paymentManagerArn) =>
      this.safeIntentCall("CreatePaymentIntent", () =>
        data.send(new CreatePaymentIntentCommand({ paymentManagerArn, ...request })),
      ),
    );
  }

  async createBuyerApprovalUrl(
    input: CreateBuyerApprovalUrlInput,
    options: CoreOptions,
  ): Promise<CreateBuyerApprovalUrlResponse> {
    if (!input.userId?.trim())
      throw new InputValidationError("Payment intent requires a nonempty buyer user ID");
    const { managerId, ...request } = input;
    return this.withPaymentManagerArn(managerId, options, (data, paymentManagerArn) =>
      this.safeIntentCall("CreateBuyerApprovalUrl", () =>
        data.send(new CreateBuyerApprovalUrlCommand({ paymentManagerArn, ...request })),
      ),
    );
  }

  async initiatePaymentIntent(
    input: InitiatePaymentIntentInput,
    options: CoreOptions,
  ): Promise<InitiatePaymentIntentResponse> {
    if (!input.userId?.trim())
      throw new InputValidationError("Payment intent requires a nonempty buyer user ID");
    const { managerId, ...request } = input;
    return this.withPaymentManagerArn(managerId, options, (data, paymentManagerArn) =>
      this.safeIntentCall("InitiatePaymentIntent", () =>
        data.send(new InitiatePaymentIntentCommand({ paymentManagerArn, ...request })),
      ),
    );
  }

  async authorizePaymentIntent(
    input: AuthorizePaymentIntentInput,
    options: CoreOptions,
  ): Promise<AuthorizePaymentIntentResponse> {
    if (!input.userId?.trim())
      throw new InputValidationError("Payment intent requires a nonempty buyer user ID");
    const { managerId, ...request } = input;
    return this.withPaymentManagerArn(managerId, options, (data, paymentManagerArn) =>
      this.safeIntentCall("AuthorizePaymentIntent", () =>
        data.send(new AuthorizePaymentIntentCommand({ paymentManagerArn, ...request })),
      ),
    );
  }

  async capturePaymentIntent(
    input: CapturePaymentIntentInput,
    options: CoreOptions,
  ): Promise<CapturePaymentIntentResponse> {
    if (!input.userId?.trim())
      throw new InputValidationError("Payment intent requires a nonempty buyer user ID");
    if (!input.clientToken?.trim())
      throw new InputValidationError("Capture requires a nonempty caller-owned client token");
    const { managerId, ...request } = input;
    return this.withPaymentManagerArn(managerId, options, (data, paymentManagerArn) =>
      this.safeIntentCall("CapturePaymentIntent", () =>
        data.send(new CapturePaymentIntentCommand({ paymentManagerArn, ...request })),
      ),
    );
  }

  async cancelPaymentIntent(
    input: CancelPaymentIntentInput,
    options: CoreOptions,
  ): Promise<CancelPaymentIntentResponse> {
    if (!input.userId?.trim())
      throw new InputValidationError("Payment intent requires a nonempty buyer user ID");
    const { managerId, ...request } = input;
    return this.withPaymentManagerArn(managerId, options, (data, paymentManagerArn) =>
      this.safeIntentCall("CancelPaymentIntent", () =>
        data.send(new CancelPaymentIntentCommand({ paymentManagerArn, ...request })),
      ),
    );
  }

  async getPaymentIntent(
    input: GetPaymentIntentInput,
    options: CoreOptions,
  ): Promise<GetPaymentIntentResponse> {
    if (!input.userId?.trim())
      throw new InputValidationError("Payment intent requires a nonempty buyer user ID");
    const { managerId, ...request } = input;
    return this.withPaymentManagerArn(managerId, options, (data, paymentManagerArn) =>
      this.safeIntentCall("GetPaymentIntent", () =>
        data.send(new GetPaymentIntentCommand({ paymentManagerArn, ...request })),
      ),
    );
  }

  async getPaymentSession(
    input: GetPaymentSessionInput,
    options: CoreOptions,
  ): Promise<GetPaymentSessionResponse> {
    const { managerId, ...request } = input;
    return this.withPaymentManagerArn(managerId, options, (data, paymentManagerArn) =>
      data.send(new GetPaymentSessionCommand({ paymentManagerArn, ...request })),
    );
  }

  async listPaymentSessions(
    input: ListPaymentSessionsInput,
    options: CoreOptions,
  ): Promise<ListPaymentSessionsResponse> {
    const { managerId, ...request } = input;
    return this.withPaymentManagerArn(managerId, options, (data, paymentManagerArn) =>
      data.send(new ListPaymentSessionsCommand({ paymentManagerArn, ...request })),
    );
  }

  // ─── payment instruments (data plane) ───────────────────────────────────────

  async getPaymentInstrument(
    input: GetPaymentInstrumentInput,
    options: CoreOptions,
  ): Promise<GetPaymentInstrumentResponse> {
    const { managerId, ...request } = input;
    return this.withPaymentManagerArn(managerId, options, (data, paymentManagerArn) =>
      data.send(new GetPaymentInstrumentCommand({ paymentManagerArn, ...request })),
    );
  }

  async getPaymentInstrumentBalance(
    input: GetPaymentInstrumentBalanceInput,
    options: CoreOptions,
  ): Promise<GetPaymentInstrumentBalanceResponse> {
    const { managerId, ...request } = input;
    return this.withPaymentManagerArn(managerId, options, (data, paymentManagerArn) =>
      data.send(new GetPaymentInstrumentBalanceCommand({ paymentManagerArn, ...request })),
    );
  }

  async listPaymentInstruments(
    input: ListPaymentInstrumentsInput,
    options: CoreOptions,
  ): Promise<ListPaymentInstrumentsResponse> {
    const { managerId, ...request } = input;
    return this.withPaymentManagerArn(managerId, options, (data, paymentManagerArn) =>
      data.send(new ListPaymentInstrumentsCommand({ paymentManagerArn, ...request })),
    );
  }

  // ─── helpers ────────────────────────────────────────────────────────────────

  private async safeIntentCall<T>(operation: string, send: () => Promise<T>): Promise<T> {
    try {
      return await send();
    } catch (error) {
      // PSP/API error messages can echo checkout details or callback secrets.
      const service = ServiceException.isInstance(error) ? error : undefined;
      const code =
        service && /^[A-Za-z][A-Za-z0-9]{0,127}$/.test(service.name)
          ? service.name
          : "PaymentIntentError";
      const requestId = service?.$metadata.requestId;
      const safeRequestId =
        requestId && /^[A-Za-z0-9-]{1,128}$/.test(requestId) ? requestId : undefined;
      const httpStatusCode = service?.$metadata.httpStatusCode;
      throw new AgentCoreCLIError(
        `${operation} failed (${code})${safeRequestId ? `; request ID ${safeRequestId}` : ""}`,
        {
          name: code,
          source:
            httpStatusCode !== undefined && httpStatusCode >= 400 && httpStatusCode < 500
              ? ERROR_SOURCE.USER
              : ERROR_SOURCE.SERVICE,
          meta: {
            operation,
            code,
            ...(safeRequestId && { requestId: safeRequestId }),
            ...(httpStatusCode !== undefined && { httpStatusCode }),
          },
        },
      );
    }
  }

  private async withPaymentManagerArn<T>(
    managerId: string,
    options: CoreOptions,
    send: (data: BedrockAgentCoreClient, paymentManagerArn: string) => Promise<T>,
  ): Promise<T> {
    if (managerId.startsWith("arn:")) {
      throw new InputValidationError("use a payment manager ID, not an ARN");
    }
    const manager = await this.getPaymentManager(managerId, options);
    if (manager.authorizerType === "CUSTOM_JWT") {
      throw new InputValidationError(
        `payment manager "${managerId}" uses the CUSTOM_JWT authorizer, so its data plane accepts only bearer tokens; ` +
          "this CLI does not support bearer tokens for payment commands yet. " +
          "Use an AWS_IAM payment manager, or call the API directly with a JWT.",
      );
    }
    if (!manager.paymentManagerArn) {
      throw new MalformedServiceResponseError(`payment manager "${managerId}" returned no ARN`);
    }
    return send(this.clients.data(toClientConfig(options)), manager.paymentManagerArn);
  }
}
