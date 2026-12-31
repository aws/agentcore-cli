import type {
  GetMemoryOutput,
  ListMemoriesOutput,
  MemoryView,
} from "@aws-sdk/client-bedrock-agentcore-control";
import type {
  GetEventInput,
  GetEventOutput,
  GetMemoryRecordInput,
  GetMemoryRecordOutput,
  ListActorsInput,
  ListActorsOutput,
  ListEventsInput,
  ListEventsOutput,
  ListMemoryRecordsInput,
  ListMemoryRecordsOutput,
  RetrieveMemoryRecordsInput,
  RetrieveMemoryRecordsOutput,
  ListSessionsInput,
  ListSessionsOutput,
} from "@aws-sdk/client-bedrock-agentcore";
import type { CoreOptions } from "../../core/types";

export interface CoreMemoryClient {
  getMemory(id: string, view: MemoryView, options: CoreOptions): Promise<GetMemoryOutput>;
  listMemories(
    nextToken: string | undefined,
    maxResults: number | undefined,
    options: CoreOptions,
  ): Promise<ListMemoriesOutput>;

  getMemoryRecord(
    input: GetMemoryRecordInput,
    options: CoreOptions,
  ): Promise<GetMemoryRecordOutput>;

  listMemoryRecords(
    input: ListMemoryRecordsInput,
    options: CoreOptions,
  ): Promise<ListMemoryRecordsOutput>;

  retrieveMemoryRecords(
    input: RetrieveMemoryRecordsInput,
    options: CoreOptions,
  ): Promise<RetrieveMemoryRecordsOutput>;

  getEvent(input: GetEventInput, options: CoreOptions): Promise<GetEventOutput>;

  listActors(input: ListActorsInput, options: CoreOptions): Promise<ListActorsOutput>;

  listSessions(input: ListSessionsInput, options: CoreOptions): Promise<ListSessionsOutput>;

  listEvents(input: ListEventsInput, options: CoreOptions): Promise<ListEventsOutput>;
}
