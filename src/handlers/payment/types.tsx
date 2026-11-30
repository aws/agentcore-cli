import type {
  GetPaymentConnectorResponse,
  GetPaymentManagerResponse,
  ListPaymentConnectorsResponse,
  ListPaymentManagersResponse,
  RotatePaymentConnectorCredentialsRequest,
  RotatePaymentConnectorCredentialsResponse,
} from "@aws-sdk/client-bedrock-agentcore-control";
import type {
  GetPaymentInstrumentRequest,
  GetPaymentInstrumentResponse,
  GetPaymentInstrumentBalanceRequest,
  GetPaymentInstrumentBalanceResponse,
  CreatePaymentIntentRequest,
  CreatePaymentIntentResponse,
  CreateBuyerApprovalUrlRequest,
  CreateBuyerApprovalUrlResponse,
  InitiatePaymentIntentRequest,
  InitiatePaymentIntentResponse,
  AuthorizePaymentIntentRequest,
  AuthorizePaymentIntentResponse,
  CapturePaymentIntentRequest,
  CapturePaymentIntentResponse,
  CancelPaymentIntentRequest,
  CancelPaymentIntentResponse,
  GetPaymentIntentRequest,
  GetPaymentIntentResponse,
  GetPaymentSessionRequest,
  GetPaymentSessionResponse,
  ListPaymentInstrumentsRequest,
  ListPaymentInstrumentsResponse,
  ListPaymentSessionsRequest,
  ListPaymentSessionsResponse,
} from "@aws-sdk/client-bedrock-agentcore";
import type { CoreOptions } from "../../core/types";

type WithPaymentManagerId<T> = Omit<T, "paymentManagerArn"> & { managerId: string };

type IntentInput<T> = Omit<WithPaymentManagerId<T>, "userId"> & { userId: string };
export type GetPaymentIntentInput = IntentInput<GetPaymentIntentRequest>;
export type CreatePaymentIntentInput = IntentInput<CreatePaymentIntentRequest>;
export type CreateBuyerApprovalUrlInput = IntentInput<CreateBuyerApprovalUrlRequest>;
export type InitiatePaymentIntentInput = IntentInput<InitiatePaymentIntentRequest>;
export type AuthorizePaymentIntentInput = IntentInput<AuthorizePaymentIntentRequest>;
export type CapturePaymentIntentInput = IntentInput<CapturePaymentIntentRequest> & {
  clientToken: string;
};
export type CancelPaymentIntentInput = IntentInput<CancelPaymentIntentRequest>;

export type GetPaymentSessionInput = WithPaymentManagerId<GetPaymentSessionRequest>;
export type ListPaymentSessionsInput = WithPaymentManagerId<ListPaymentSessionsRequest>;
export type GetPaymentInstrumentInput = WithPaymentManagerId<GetPaymentInstrumentRequest>;
export type GetPaymentInstrumentBalanceInput =
  WithPaymentManagerId<GetPaymentInstrumentBalanceRequest>;
export type ListPaymentInstrumentsInput = WithPaymentManagerId<ListPaymentInstrumentsRequest>;

export interface CorePaymentClient {
  getPaymentManager(id: string, options: CoreOptions): Promise<GetPaymentManagerResponse>;
  listPaymentManagers(
    nextToken: string | undefined,
    maxResults: number | undefined,
    options: CoreOptions,
  ): Promise<ListPaymentManagersResponse>;
  getPaymentConnector(
    managerId: string,
    connectorId: string,
    options: CoreOptions,
  ): Promise<GetPaymentConnectorResponse>;
  listPaymentConnectors(
    managerId: string,
    nextToken: string | undefined,
    maxResults: number | undefined,
    options: CoreOptions,
  ): Promise<ListPaymentConnectorsResponse>;
  rotatePaymentConnectorCredentials(
    request: RotatePaymentConnectorCredentialsRequest,
    options: CoreOptions,
  ): Promise<RotatePaymentConnectorCredentialsResponse>;

  createPaymentIntent(
    request: CreatePaymentIntentInput,
    options: CoreOptions,
  ): Promise<CreatePaymentIntentResponse>;
  createBuyerApprovalUrl(
    request: CreateBuyerApprovalUrlInput,
    options: CoreOptions,
  ): Promise<CreateBuyerApprovalUrlResponse>;
  initiatePaymentIntent(
    request: InitiatePaymentIntentInput,
    options: CoreOptions,
  ): Promise<InitiatePaymentIntentResponse>;
  authorizePaymentIntent(
    request: AuthorizePaymentIntentInput,
    options: CoreOptions,
  ): Promise<AuthorizePaymentIntentResponse>;
  capturePaymentIntent(
    request: CapturePaymentIntentInput,
    options: CoreOptions,
  ): Promise<CapturePaymentIntentResponse>;
  cancelPaymentIntent(
    request: CancelPaymentIntentInput,
    options: CoreOptions,
  ): Promise<CancelPaymentIntentResponse>;

  getPaymentIntent(
    request: GetPaymentIntentInput,
    options: CoreOptions,
  ): Promise<GetPaymentIntentResponse>;

  // Core resolves the selected manager ID to the ARN required by the data plane.
  getPaymentSession(
    request: GetPaymentSessionInput,
    options: CoreOptions,
  ): Promise<GetPaymentSessionResponse>;
  listPaymentSessions(
    request: ListPaymentSessionsInput,
    options: CoreOptions,
  ): Promise<ListPaymentSessionsResponse>;
  getPaymentInstrument(
    request: GetPaymentInstrumentInput,
    options: CoreOptions,
  ): Promise<GetPaymentInstrumentResponse>;
  getPaymentInstrumentBalance(
    request: GetPaymentInstrumentBalanceInput,
    options: CoreOptions,
  ): Promise<GetPaymentInstrumentBalanceResponse>;
  listPaymentInstruments(
    request: ListPaymentInstrumentsInput,
    options: CoreOptions,
  ): Promise<ListPaymentInstrumentsResponse>;
}
