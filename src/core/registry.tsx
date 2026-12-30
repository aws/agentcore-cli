import type { CoreRegistryClient } from "../handlers/registry/types";
import type { RegistryAwsClients } from "./types";
import { toClientConfig } from "./utils";

export class RegistryClient implements CoreRegistryClient {
  constructor(private readonly clients: RegistryAwsClients) {}

  create: CoreRegistryClient["create"] = async (input, options) => {
    const { CreateRegistryCommand } = await import("@aws-sdk/client-agent-registry-control");
    const client = await this.clients.registryControl(toClientConfig(options));
    return client.send(new CreateRegistryCommand(input));
  };

  add: CoreRegistryClient["add"] = async (input, options) => {
    const { CreateRegistryRecordCommand } = await import("@aws-sdk/client-agent-registry-control");
    const client = await this.clients.registryControl(toClientConfig(options));
    return client.send(new CreateRegistryRecordCommand(input));
  };

  submit: CoreRegistryClient["submit"] = async (input, options) => {
    const { SubmitRegistryRecordForApprovalCommand } =
      await import("@aws-sdk/client-agent-registry-control");
    const client = await this.clients.registryControl(toClientConfig(options));
    return client.send(new SubmitRegistryRecordForApprovalCommand(input));
  };

  approve: CoreRegistryClient["approve"] = async (input, options) => {
    const { UpdateRegistryRecordStatusCommand } =
      await import("@aws-sdk/client-agent-registry-control");
    const client = await this.clients.registryControl(toClientConfig(options));
    return client.send(new UpdateRegistryRecordStatusCommand({ ...input, status: "APPROVED" }));
  };

  list: CoreRegistryClient["list"] = async (input, options) => {
    const { ListRegistryRecordsCommand } = await import("@aws-sdk/client-agent-registry-control");
    const client = await this.clients.registryControl(toClientConfig(options));
    return client.send(new ListRegistryRecordsCommand(input));
  };

  search: CoreRegistryClient["search"] = async (input, options) => {
    const { SearchDiscoverableRegistryRecordsCommand } =
      await import("@aws-sdk/client-agent-registry");
    const client = await this.clients.registryData(toClientConfig(options));
    return client.send(new SearchDiscoverableRegistryRecordsCommand(input));
  };
}
