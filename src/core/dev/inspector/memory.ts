import type { HttpRequest, HttpResponse } from "../../../io/httpServer";
import { apiError, asString, json, parseJsonBody } from "./respond";
import type { InspectorDeps, InspectorMemory } from "./types";

const MEMORY_PROBE_NAME = "__probe__";

export async function handleListMemoryRecords(
  deps: InspectorDeps,
  url: URL,
): Promise<HttpResponse> {
  if (!deps.memoryRecords) return apiError(404, "Memory browsing is not available");

  const memoryName = url.searchParams.get("memoryName");
  const namespace = url.searchParams.get("namespace");
  if (!memoryName || !namespace) return apiError(400, "memoryName and namespace are required");

  // The Inspector uses this request to detect whether its optional Memory API is available.
  if (memoryName === MEMORY_PROBE_NAME && namespace === MEMORY_PROBE_NAME) {
    return json(200, { success: true, records: [] });
  }

  const memory = findMemory(deps, memoryName);
  if (!memory?.id) return apiError(404, "Memory not found");

  try {
    const records = await deps.memoryRecords.list({ memoryId: memory.id, namespace });
    return json(200, { success: true, records });
  } catch {
    return apiError(500, "Failed to list memory records");
  }
}

export async function handleSearchMemoryRecords(
  deps: InspectorDeps,
  request: HttpRequest,
): Promise<HttpResponse> {
  if (!deps.memoryRecords) return apiError(404, "Memory browsing is not available");

  const body = parseJsonBody(request.body);
  const memoryName = asString(body?.memoryName);
  const namespace = asString(body?.namespace);
  const searchQuery = asString(body?.searchQuery);
  if (!memoryName || !namespace || !searchQuery?.trim()) {
    return apiError(400, "memoryName, namespace, and searchQuery are required");
  }

  const memory = findMemory(deps, memoryName);
  if (!memory?.id) return apiError(404, "Memory not found");

  try {
    const records = await deps.memoryRecords.search({
      memoryId: memory.id,
      namespace,
      searchQuery: searchQuery.trim(),
    });
    return json(200, { success: true, records });
  } catch {
    return apiError(500, "Failed to search memory records");
  }
}

function findMemory(deps: InspectorDeps, name: string): InspectorMemory | undefined {
  return deps.memories?.find((memory) => memory.name === name);
}
