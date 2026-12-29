import type {
  CreateRegistryRequest,
  CreateRegistryResponse,
  CreateRegistryRecordRequest,
  CreateRegistryRecordResponse,
  SubmitRegistryRecordForApprovalRequest,
  SubmitRegistryRecordForApprovalResponse,
  UpdateRegistryRecordStatusRequest,
  UpdateRegistryRecordStatusResponse,
  ListRegistryRecordsRequest,
  ListRegistryRecordsResponse,
} from "@aws-sdk/client-agent-registry-control";
import type {
  SearchDiscoverableRegistryRecordsRequest,
  SearchDiscoverableRegistryRecordsResponse,
} from "@aws-sdk/client-agent-registry";
import type { CoreOptions } from "../../core/types";
export interface CoreRegistryClient {
  create(input: CreateRegistryRequest, options: CoreOptions): Promise<CreateRegistryResponse>;
  add(
    input: CreateRegistryRecordRequest,
    options: CoreOptions,
  ): Promise<CreateRegistryRecordResponse>;
  submit(
    input: SubmitRegistryRecordForApprovalRequest,
    options: CoreOptions,
  ): Promise<SubmitRegistryRecordForApprovalResponse>;
  approve(
    input: Omit<UpdateRegistryRecordStatusRequest, "status">,
    options: CoreOptions,
  ): Promise<UpdateRegistryRecordStatusResponse>;
  list(
    input: ListRegistryRecordsRequest,
    options: CoreOptions,
  ): Promise<ListRegistryRecordsResponse>;
  search(
    input: SearchDiscoverableRegistryRecordsRequest,
    options: CoreOptions,
  ): Promise<SearchDiscoverableRegistryRecordsResponse>;
}
