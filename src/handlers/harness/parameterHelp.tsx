// Long-form help for the harness write parameters, rendered into the
// "Parameter details" section of `harness create --help` and
// `harness update --help` (see router/flags.tsx/formatParameterDetails).
//
// The content is modeled on the AWS CLI's generated help for
// `aws bedrock-agentcore-control create-harness`: a type annotation (the first
// line, shown next to the flag name), prose, the JSON syntax of the value, and
// a copy-pasteable example. Fields marked [required] are required within their
// enclosing object, not on the command line.

export const parameterHelp = {
  name: `(string)
The name of the harness. Must start with a letter and contain only
alphanumeric characters and underscores.

Pattern: [a-zA-Z][a-zA-Z0-9_]{0,39}`,

  executionRoleArn: `(string)
The ARN of the IAM role the harness assumes when running. The role must
trust bedrock-agentcore.amazonaws.com and have permissions for the services
the agent needs (Bedrock model invocation, CloudWatch Logs, built-in tools,
memory, ...).

When omitted, the CLI provisions a default per-harness role named
AgentCoreHarness-<name> with the baseline policy and uses it. That policy does
not grant lifecycle-hook target access. Supply a role with lambda:InvokeFunction,
sns:Publish, or events:PutEvents on the exact configured target ARNs. Preserve
Lambda aliases/version qualifiers in the policy. Cross-account targets also
need a resource policy permitting the role. Customer roles are not modified.
Update never provisions or changes role permissions: when adding or replacing
hooks, update your execution-role policy separately before invoking.

Example:
  --execution-role-arn arn:aws:iam::123456789012:role/MyHarnessRole`,

  systemPrompt: `(string)
The system prompt that defines the agent's behavior and instructions. The
CLI wraps the string into the API's content-block list ([{"text": ...}])
for you.

Example:
  --system-prompt 'You are a concise research assistant.'`,

  model: `(JSON: tagged union object)
The model configuration for the harness. Supports Amazon Bedrock, OpenAI,
Google Gemini, and a LiteLLM gateway. Exactly one of the following top-level
keys can be set: bedrockModelConfig, openAiModelConfig, geminiModelConfig,
liteLlmModelConfig. Omission uses the service default on create and retains
the existing model on update or invocation.

For LiteLLM, supply your gateway's apiBase URL and configured model alias.
The CLI prefixes the alias with litellm_proxy/ to route through your gateway.
An alias already carrying that prefix is kept unchanged. Supply apiKeyArn
for the gateway API key; do not supply an upstream provider key. The CLI
requires this credential for the LiteLLM proxy SDK path.
Routing overrides in additionalParams (model, api_base, base_url,
custom_llm_provider, use_litellm_proxy, fallbacks) are rejected by the CLI.
Configure routing and fallbacks on the gateway instead.

JSON syntax:
  {
    "bedrockModelConfig": {
      "modelId": "string",              // [required] Bedrock model ID
      "maxTokens": integer,             // per model call, min 1
      "temperature": float,             // 0.0 - 2.0
      "topP": float,                    // 0.0 - 1.0
      "apiFormat": "converse_stream" | "responses" | "chat_completions",
      "additionalParams": {...}         // passed through to the provider
    },
    "openAiModelConfig": {
      "modelId": "string",              // [required]
      "apiKeyArn": "string",            // [required] AgentCore Identity
                                        // API-key credential-provider ARN
      "maxTokens": integer,
      "temperature": float,
      "topP": float,
      "apiFormat": "chat_completions" | "responses",
      "apiBase": "string",              // optional trusted OpenAI-compatible URL
      "additionalParams": {...}
    },
    "geminiModelConfig": {
      "modelId": "string",              // [required]
      "apiKeyArn": "string",            // [required]
      "maxTokens": integer,
      "temperature": float,
      "topP": float,
      "topK": integer,                  // 0 - 500
      "additionalParams": {...}
    },
    "liteLlmModelConfig": {
      "modelId": "string",              // [required] gateway model alias
      "apiKeyArn": "string",            // [required by CLI] gateway credential
      "apiBase": "string",              // [required by CLI] gateway URL
      "maxTokens": integer,
      "temperature": float,
      "topP": float,
      "additionalParams": {...}
    }
  }

Example:
  --model '{"bedrockModelConfig":{"modelId":"global.anthropic.claude-sonnet-5-5"}}'
  --model '{"liteLlmModelConfig":{"modelId":"my-model","apiBase":"https://gateway.example.com/v1","apiKeyArn":"arn:aws:bedrock-agentcore:us-west-2:123456789012:token-vault/default/apikeycredentialprovider/model-proxy"}}'`,

  nativeModel: `(JSON: tagged union object; inline or file://path)
Native HarnessModelConfiguration, mutually exclusive with --model. The same
four provider keys are supported, but LiteLLM modelId is sent unchanged and
apiBase/apiKeyArn are optional, as in the API. Use this explicit path for a
provider-qualified LiteLLM model rather than a gateway alias. The existing
--model gateway URL, credential, alias and routing safeguards are unchanged.
No project apiKeyCredentialName is accepted by the imperative API.

Example:
  --native-model '{"liteLlmModelConfig":{"modelId":"bedrock/us.anthropic.claude-haiku-4-5-20251001-v1:0"}}'
  --native-model file://model.json

API: https://docs.aws.amazon.com/bedrock-agentcore-control/latest/APIReference/API_HarnessModelConfiguration.html`,

  tools: `(JSON: list of objects)
The tools available to the agent: remote MCP servers, AgentCore Gateway,
AgentCore Browser, Code Interpreter, or inline functions. Each entry's
"config" is a tagged union whose single key matches the entry's "type".
The shared OAuth request type models AUTHORIZATION_CODE and defaultReturnUrl,
but Harness outbound authentication to Gateway does not support that grant,
even with a callback URL. Use a flow supported by the Harness service.

JSON syntax:
  [
    {
      "type": "remote_mcp" | "agentcore_browser" | "agentcore_gateway"
            | "inline_function" | "agentcore_code_interpreter",  // [required]
      "name": "string",                 // unique; inferred when omitted
      "config": {
        "remoteMcp": {
          "url": "string",              // [required] MCP endpoint URL
          "headers": {"string": "string", ...},
          "outboundAuth": {             // choose one; SigV4 uses the execution role
            "awsIam": {"service": "string", "region": "string"},
            "none": {}
          }
        },
        "agentCoreBrowser": {
          "browserArn": "string"        // omit to use the built-in Browser
        },
        "agentCoreGateway": {
          "gatewayArn": "string",       // [required]
          "outboundAuth": {             // defaults to awsIam when omitted
            "awsIam": {},
            "none": {},
            "oauth": {
              "providerArn": "string",  // [required]
              "scopes": ["string", ...],
              "customParameters": {"string": "string", ...},
              "grantType": "CLIENT_CREDENTIALS" | "AUTHORIZATION_CODE"
                         | "TOKEN_EXCHANGE",
              "defaultReturnUrl": "string"
            }
          }
        },
        "inlineFunction": {
          "description": "string",      // [required] shown to the model
          "inputSchema": {...}          // [required] JSON Schema
        },
        "agentCoreCodeInterpreter": {
          "codeInterpreterArn": "string" // omit to use the built-in one
        }
      }
    },
    ...
  ]

Example:
  --tools '[{"type":"agentcore_browser","config":{"agentCoreBrowser":{}}},{"type":"remote_mcp","config":{"remoteMcp":{"url":"https://mcp.example.com/sse"}}}]'`,

  messages: `(JSON: ordered HarnessMessage[]; inline or file://path)
Mutually exclusive with --prompt. --prompt is shorthand for one user text
message. Messages and content blocks retain their order and JSON structure.
No tool is executed locally by the CLI.

JSON syntax:
  [{
    "role": "user" | "assistant",       // [required]
    "content": [                        // [required] choose one key per block
      {"text": "string"},
      {"toolUse": {"name":"string", "toolUseId":"string", "input":{...}}},
      {"toolResult": {
        "toolUseId": "string",          // [required] matching pending call
        "status": "success" | "error",
        "content": [{"text":"string"}, {"json":{...}}] // [required]
      }},
      {"reasoningContent": {"reasoningText":{"text":"string","signature":"string"}}},
      {"reasoningContent": {"redactedContent":"AP8BAg=="}}
    ]
  }]

redactedContent is canonical padded base64, decoded to SDK bytes. It is not
an array of numbers. Tool-result JSON is kept as JSON, never flattened.
Read the COMPLETE response and final stopReason before performing an external
inline-function call. Only a valid tool_use handoff permits continuation;
a later hook can veto an earlier streamed request. Submit the matching result
with the same --session-id, resupplying invocation tool overrides as needed.
The hookEvents result field preserves events after messageStop; SNS/EventBridge
events confirm scheduled dispatch, not delivery. Never infer a decision for them.

Examples:
  --messages '[{"role":"user","content":[{"text":"Hello"}]}]'
  --session-id 12345678-1234-1234-1234-123456789012 --messages file://result.json

API: https://docs.aws.amazon.com/bedrock-agentcore/latest/APIReference/API_HarnessMessage.html
Guide: https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/harness-tools.html#harness-inline-functions`,

  systemPromptBlocks: `(JSON: HarnessSystemContentBlock[]; inline or file://path)
Structured alternative to literal --system-prompt text; the two are mutually
exclusive. A JSON-looking --system-prompt remains literal text. No persistent
resource or project file is changed by an invocation override.

JSON syntax: [{"text":"string"}, ...]
Examples:
  --system-prompt-blocks '[{"text":"Be concise."},{"text":"Cite sources."}]'
  --system-prompt-blocks file://instructions.json

API: https://docs.aws.amazon.com/bedrock-agentcore/latest/APIReference/API_HarnessSystemContentBlock.html`,

  allowedToolsJson: `(JSON: string[]; inline or file://path)
Alternative to repeatable --allowed-tools; the two are mutually exclusive.
Omission uses the harness default. An explicit [] sends an empty allowlist.
Tool selection is not an IAM policy and does not restrict direct exec access.

Examples:
  --allowed-tools-json '[]'
  --allowed-tools-json '["@builtin/read","@research/search"]'

API: https://docs.aws.amazon.com/bedrock-agentcore/latest/APIReference/API_InvokeHarness.html`,

  hooks: `(JSON: list of tagged union objects; inline or file://path)
Persistent lifecycle hooks. At most 20, with unique names across all event types.
Each list entry sets exactly one event key, and each target exactly one target
key. Names are 1-64 characters matching ^[a-zA-Z0-9_-]+$.

JSON syntax (choose one event and one target for each entry):
  [{
    "beforeInvocation" | "afterInvocation" | "beforeToolCall" | "afterToolCall": {
      "name": "string",                 // [required] unique hook name
      "target": {                        // [required] exactly one member
        "lambda": {
          "arn": "string",               // [required] function, version or alias ARN
          "timeoutSeconds": integer,     // 1-900, service default 60
          "failureMode": "allow" | "deny" // service default deny (lowercase)
        },
        "sns": { "arn": "string" },      // [required] topic ARN
        "eventBridge": { "arn": "string" } // [required] event-bus ARN
      }
    }
  }]

Lambda runs synchronously and must return {"decision":"allow"|"deny"},
optionally with a reason. failureMode controls errors, timeouts and invalid
responses, not context truncation. beforeInvocation deny stops the invocation;
beforeToolCall deny skips that call; afterToolCall deny retains the result then
stops. afterInvocation cannot retract output. SNS and EventBridge only schedule
notifications: a hookEvent does not confirm delivery and has no decision.

On update, omission retains hooks; a supplied list replaces them; [] removes
all hooks. No optionalValue wrapper. Hooks cannot be overridden on invoke.
The execution role needs narrowly scoped target permissions; the imperative
baseline role does NOT include them, and update never modifies IAM policies.

API: https://docs.aws.amazon.com/bedrock-agentcore-control/latest/APIReference/API_HarnessHook.html
Guide: https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/harness-lifecycle-hooks.html

Examples:
  --hooks '[{"beforeInvocation":{"name":"guard","target":{"lambda":{"arn":"arn:aws:lambda:us-west-2:123456789012:function:guard:live","timeoutSeconds":5,"failureMode":"deny"}}}}]'
  --hooks file://hooks.json
  --hooks '[]'`,

  skills: `(JSON: list of tagged union objects)
The skills available to the agent — bundles of files the agent can pull into
its context on demand. Each entry sets exactly one of: path, s3, git,
awsSkills.

JSON syntax:
  [
    {
      "path": "string",                 // filesystem path to the skill
      "s3": {
        "uri": "string"                 // [required] e.g. s3://bucket/skill/
      },
      "git": {
        "url": "string",                // [required] HTTPS repository URL
        "path": "string",               // subdirectory within the repo
        "auth": {
          "credentialArn": "string",    // [required] AgentCore Identity ARN
          "username": "string"          // defaults to "oauth2"
        }
      },
      "awsSkills": {
        "paths": ["string", ...]        // glob filters, e.g. "core-skills/*"
      }
    },
    ...
  ]

Example:
  --skills '[{"s3":{"uri":"s3://my-bucket/skills/reviewer/"}}]'`,

  allowedTools: `(list of strings)
The tools the agent is allowed to use. Supports glob patterns: * for all
tools, @builtin for all built-in tools, or @serverName/toolName for a
specific MCP server tool. Pass one or more space-separated patterns.

Example:
  --allowed-tools '@builtin' '@my-server/search'`,

  memory: `(JSON: tagged union object)
The AgentCore Memory configuration for persisting conversation context
across sessions. Exactly one of the following top-level keys can be set:
managedMemoryConfiguration (the service creates and manages a memory
resource), agentCoreMemoryConfiguration (bring your own), disabled.

JSON syntax:
  {
    "managedMemoryConfiguration": {
      "strategies": ["SEMANTIC" | "SUMMARIZATION" | "USER_PREFERENCE"
                   | "EPISODIC", ...],  // defaults to SEMANTIC+SUMMARIZATION
      "eventExpiryDuration": integer,   // retention in days, 3-365 (30)
      "encryptionKeyArn": "string"      // customer KMS key; not updatable
    },
    "agentCoreMemoryConfiguration": {
      "arn": "string",                  // [required] memory resource ARN
      "actorId": "string",
      "messagesCount": integer,
      "retrievalConfig": {
        "<namespace>": {
          "topK": integer,
          "relevanceScore": float,
          "strategyId": "string"
        }, ...
      }
    },
    "disabled": {}
  }

Example:
  --memory '{"managedMemoryConfiguration":{}}'`,

  truncation: `(JSON object)
The truncation configuration for managing conversation context when it
exceeds model limits. "config" is a tagged union matching the chosen
strategy (none for "none").

JSON syntax:
  {
    "strategy": "sliding_window" | "summarization" | "none",  // [required]
    "config": {
      "slidingWindow": {
        "messagesCount": integer        // recent messages to retain
      },
      "summarization": {
        "summaryRatio": float,
        "preserveRecentMessages": integer,
        "summarizationSystemPrompt": "string"
      }
    }
  }

Example:
  --truncation '{"strategy":"sliding_window","config":{"slidingWindow":{"messagesCount":40}}}'`,

  environment: `(JSON: tagged union object)
The compute environment configuration for the harness: network mode,
session lifecycle, and filesystem mounts. Only top-level key:
agentCoreRuntimeEnvironment.

JSON syntax:
  {
    "agentCoreRuntimeEnvironment": {
      "lifecycleConfiguration": {
        "idleRuntimeSessionTimeout": integer, // seconds, 60-28800 (900)
        "maxLifetime": integer                // seconds, 60-28800 (28800)
      },
      "networkConfiguration": {
        "networkMode": "PUBLIC" | "VPC",      // [required]
        "networkModeConfig": {                // required for VPC mode
          "subnets": ["string", ...],
          "securityGroups": ["string", ...]
        }
      },
      "filesystemConfigurations": [           // up to 5 mounts; each entry
        {                                     // sets exactly one key
          "sessionStorage": {
            "mountPath": "string"             // [required] /mnt/<dir>
          },
          "s3FilesAccessPoint": {
            "accessPointArn": "string",       // [required]
            "mountPath": "string"             // [required]
          },
          "efsAccessPoint": {
            "accessPointArn": "string",       // [required]
            "mountPath": "string"             // [required]
          }
        },
        ...
      ]
    }
  }

Example:
  --environment '{"agentCoreRuntimeEnvironment":{"networkConfiguration":{"networkMode":"PUBLIC"}}}'`,

  environmentArtifact: `(JSON: tagged union object)
The environment artifact for the harness, such as a custom container image
with additional dependencies. Only top-level key: containerConfiguration.

JSON syntax:
  {
    "containerConfiguration": {
      "containerUri": "string"          // [required] ECR image URI
    }
  }

Example:
  --environment-artifact '{"containerConfiguration":{"containerUri":"123456789012.dkr.ecr.us-east-1.amazonaws.com/my-agent:latest"}}'`,

  environmentVariables: `(JSON: map of string to string)
Environment variables to set in the harness runtime environment. Up to 50
entries; keys up to 100 characters, values up to 5000.

Example:
  --environment-variables '{"LOG_LEVEL":"debug","FEATURE_FLAG":"on"}'`,

  authorizerConfiguration: `(JSON: tagged union object)
Inbound authorization for authenticating incoming requests. Only top-level
key: customJWTAuthorizer. When omitted, callers authenticate with AWS IAM.

JSON syntax:
  {
    "customJWTAuthorizer": {
      "discoveryUrl": "string",         // [required] .../.well-known/
                                        // openid-configuration URL
      "allowedAudience": ["string", ...],
      "allowedClients": ["string", ...],
      "allowedScopes": ["string", ...],
      "advertisedScopeMapping": {"scope": "advertised-scope"},
      "customClaims": [{"inboundTokenClaimName":"string","inboundTokenClaimValueType":"STRING","authorizingClaimMatchValue":{"claimMatchValue":{"matchValueString":"string"},"claimMatchOperator":"EQUALS"}}]
    }
  }

Example:
  --authorizer-configuration '{"customJWTAuthorizer":{"discoveryUrl":"https://idp.example.com/.well-known/openid-configuration","allowedAudience":["my-app"]}}'`,
};
