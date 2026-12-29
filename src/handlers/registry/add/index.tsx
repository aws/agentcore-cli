import z from "zod";
import type { RecordType, Descriptors } from "@aws-sdk/client-agent-registry-control";
import { SourceResolver, type AppIO } from "../../../io";
import { createHandler, flag } from "../../../router";
import { JsonRendererKey } from "../../../tui";
import type { Core } from "../../types";
import { coreOptsFromCtx, parseJsonFlagWithSchema } from "../../utils";
import { registryId, nameFlag, descriptionFlag } from "../flags";

// Building the command tree (including --help) must not load the Registry SDK.
const recordTypes = {
  AGENT: "AGENT",
  CUSTOM: "CUSTOM",
  GATEWAY: "GATEWAY",
  MCP: "MCP",
  SKILL: "SKILL",
  WEB_BOT: "WEB_BOT",
} as const satisfies { [K in RecordType]: K };

// Reject misspelled keys that the SDK would silently omit. The service validates
// each descriptor's protocol-specific fields and compatibility with the record type.
const descriptor = z.looseObject({ data: z.string().optional() }).optional();
const sourceDescriptor = z
  .strictObject({
    source: z.strictObject({ fromUrl: z.looseObject({ url: z.string().min(1) }) }),
  })
  .optional();
const descriptorsSchema = z
  .strictObject({
    mcpServer: descriptor,
    a2aAgentCard: descriptor,
    agentSkillsDefinition: descriptor,
    custom: descriptor,
    http: sourceDescriptor,
    agui: sourceDescriptor,
    signatureAgentCard: descriptor,
  } satisfies Record<keyof Descriptors, z.ZodType>)
  .refine((value) => Object.keys(value).length > 0, "provide at least one descriptor");

export const createAddRegistryHandler = (core: Core, io: AppIO) =>
  createHandler({
    name: "add",
    description: "add a record to a registry",
    flags: [
      registryId,
      nameFlag,
      descriptionFlag,
      flag(
        "record-type",
        "record type (" + Object.values(recordTypes).join(" | ") + ")",
        z.enum(recordTypes),
      ),
      flag(
        "descriptors",
        "descriptor JSON object, file://<path>, or '-' for stdin",
        z.string().min(1),
        { sensitive: true },
      ),
    ],
    handle: async (ctx, flags) => {
      const raw = await new SourceResolver({ stdin: io.stdin }).resolveText(
        "descriptors",
        flags.descriptors,
      );
      const descriptors = parseJsonFlagWithSchema("descriptors", raw, descriptorsSchema);

      ctx.require(JsonRendererKey).renderJson(
        await core.registry.add(
          {
            registryId: flags["registry-id"],
            name: flags.name,
            description: flags.description,
            recordType: flags["record-type"],
            descriptors,
          },
          coreOptsFromCtx(ctx),
        ),
      );
    },
  });
