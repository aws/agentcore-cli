import z from "zod";
import {
  HarnessBedrockApiFormat,
  HarnessConversationRole,
  HarnessOpenAiApiFormat,
  HarnessToolType,
  HarnessToolUseStatus,
  HarnessToolUseType,
  OAuthGrantType,
} from "@aws-sdk/client-bedrock-agentcore";

// These are API inputs, not project specifications: no project credential
// references, provider normalization, or persistent defaults belong here.
const json = z.json();
const text = z.strictObject({ text: z.string() });
const base64 = z
  .string()
  .regex(
    /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/,
    "expected padded base64",
  )
  .refine(
    (value) => Buffer.from(value, "base64").toString("base64") === value,
    "expected canonical base64",
  )
  .transform((value) => Uint8Array.from(Buffer.from(value, "base64")));

export const messagesSchema = z.array(
  z.strictObject({
    role: z.enum(HarnessConversationRole),
    content: z.array(
      z.union([
        text,
        z.strictObject({
          toolUse: z.strictObject({
            name: z.string(),
            toolUseId: z.string(),
            input: json,
            type: z.enum(HarnessToolUseType).optional(),
            serverName: z.string().optional(),
          }),
        }),
        z.strictObject({
          toolResult: z.strictObject({
            toolUseId: z.string(),
            content: z.array(z.union([text, z.strictObject({ json })])),
            status: z.enum(HarnessToolUseStatus).optional(),
            type: z.enum(HarnessToolUseType).optional(),
          }),
        }),
        z.strictObject({
          reasoningContent: z.union([
            z.strictObject({
              reasoningText: z.strictObject({ text: z.string(), signature: z.string().optional() }),
            }),
            z.strictObject({ redactedContent: base64 }),
          ]),
        }),
      ]),
    ),
  }),
);

export const systemPromptSchema = z.array(text);
export const allowedToolsSchema = z.array(z.string().min(1).max(64));

const modelOptions = {
  modelId: z.string().min(1),
  maxTokens: z.number().int().optional(),
  temperature: z.number().optional(),
  topP: z.number().optional(),
  additionalParams: json.optional(),
};
export const modelSchema = z.union([
  z.strictObject({
    bedrockModelConfig: z.strictObject({
      ...modelOptions,
      apiFormat: z.enum(HarnessBedrockApiFormat).optional(),
    }),
  }),
  z.strictObject({
    openAiModelConfig: z.strictObject({
      ...modelOptions,
      apiKeyArn: z.string(),
      apiBase: z.string().optional(),
      apiFormat: z.enum(HarnessOpenAiApiFormat).optional(),
    }),
  }),
  z.strictObject({
    geminiModelConfig: z.strictObject({
      ...modelOptions,
      apiKeyArn: z.string(),
      topK: z.number().int().optional(),
    }),
  }),
  z.strictObject({
    liteLlmModelConfig: z.strictObject({
      ...modelOptions,
      apiKeyArn: z.string().optional(),
      apiBase: z.string().optional(),
    }),
  }),
]);

const unit = z.strictObject({});
export const toolsSchema = z.array(
  z.strictObject({
    type: z.enum(HarnessToolType),
    name: z.string().optional(),
    config: z
      .union([
        z.strictObject({
          remoteMcp: z.strictObject({
            url: z.string(),
            headers: z.record(z.string(), z.string()).optional(),
            outboundAuth: z
              .union([
                z.strictObject({ none: unit }),
                z.strictObject({
                  awsIam: z.strictObject({ service: z.string(), region: z.string().optional() }),
                }),
              ])
              .optional(),
          }),
        }),
        z.strictObject({ agentCoreBrowser: z.strictObject({ browserArn: z.string().optional() }) }),
        z.strictObject({
          agentCoreCodeInterpreter: z.strictObject({ codeInterpreterArn: z.string().optional() }),
        }),
        z.strictObject({
          agentCoreGateway: z.strictObject({
            gatewayArn: z.string(),
            outboundAuth: z
              .union([
                z.strictObject({ awsIam: unit }),
                z.strictObject({ none: unit }),
                z.strictObject({
                  oauth: z.strictObject({
                    providerArn: z.string(),
                    scopes: z.array(z.string()),
                    customParameters: z.record(z.string(), z.string()).optional(),
                    grantType: z.enum(OAuthGrantType).optional(),
                    defaultReturnUrl: z.string().optional(),
                  }),
                }),
              ])
              .optional(),
          }),
        }),
        z.strictObject({
          inlineFunction: z.strictObject({ description: z.string(), inputSchema: json }),
        }),
      ])
      .optional(),
  }),
);

export const skillsSchema = z.array(
  z.union([
    z.strictObject({ path: z.string() }),
    z.strictObject({ s3: z.strictObject({ uri: z.string() }) }),
    z.strictObject({
      git: z.strictObject({
        url: z.string(),
        path: z.string().optional(),
        auth: z
          .strictObject({ credentialArn: z.string(), username: z.string().optional() })
          .optional(),
      }),
    }),
    z.strictObject({ awsSkills: z.strictObject({ paths: z.array(z.string()).optional() }) }),
  ]),
);
