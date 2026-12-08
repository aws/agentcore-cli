# Harness Project Configuration

[Back to README](../README.md) | [Command reference](../command.md)

- [Harness project files](#harness-project-files)
- [Model](#model)
- [System prompt](#system-prompt)
- [Memory](#memory)
- [Tools and tool access](#tools-and-tool-access)
- [Lifecycle hooks](#lifecycle-hooks)
- [Skills](#skills)
- [Per-invocation overrides and inline functions](#per-invocation-overrides-and-inline-functions)
- [Conversation context and invocation limits](#conversation-context-and-invocation-limits)
- [Environment and containers](#environment-and-containers)
- [Networking and authentication](#networking-and-authentication)
- [Connections](#connections)
- [Session lifetime and storage](#session-lifetime-and-storage)
- [Tags](#tags)
- [Validation](#validation)

## Harness Project Files

The `agentcore create` wizard's harness option and `agentcore add harness` share the same
scaffolding flow. Each harness has `app/<name>/harness.yaml` and
`app/<name>/system-prompt.md`:

```text
my-project/
  agentcore/
    agentcore.json
  app/
    assistant/
      harness.yaml
      system-prompt.md
```

`agentcore/agentcore.json` registers the harness and its directory.
`harness.yaml` configures the agent running there. Keep its `name` aligned with
the registry entry. The name starts with a letter and contains letters, numbers,
or underscores. Deployed names also include the project and target names, so
the combined name must fit the service's 40-character Harness name limit.

The generated YAML keeps a few active settings and comments showing options you
can add. Commented values such as `maxIterations: 15` are examples, not defaults.
The following is a small valid configuration:

```yaml
name: assistant
model:
  bedrockModelConfig:
    modelId: global.anthropic.claude-sonnet-5-5
memory:
  managedMemoryConfiguration: {}
```

Edit the file, then run `agentcore deploy` from the project directory to
apply changes. A local edit does not update an already deployed harness.
The examples below are separate alternatives or sections to add to your file.
Replace a section when switching modes rather than keeping fields from both.
Replace example ARNs, URLs, and resource IDs with your own.

The generated file follows the Harness API's nesting. CLI flags and construct
inputs are unchanged. The old flat YAML shape is not supported.

## Model

Select one configuration under `model`: `bedrockModelConfig`, `openAiModelConfig`,
`geminiModelConfig`, or `liteLlmModelConfig`. Each requires `modelId`. Choose a
model supported by the selected provider and API format.

| Provider   | Credentials                                                 | Provider-specific options                                                  |
| ---------- | ----------------------------------------------------------- | -------------------------------------------------------------------------- |
| `bedrock`  | Harness execution role                                      | `apiFormat`: `converse_stream`, `responses`, or `chat_completions`         |
| `open_ai`  | `apiKeyArn` is required                                     | `apiFormat`: `responses` or `chat_completions`; optional trusted `apiBase` |
| `gemini`   | `apiKeyArn` is required                                     | `topK`: integer from 0 to 500                                              |
| `lite_llm` | Optional in native YAML; required for CLI gateway authoring | Native provider ID or explicit gateway route                               |

`apiKeyArn` identifies an AgentCore Identity API-key credential provider, not a
raw API key or a Secrets Manager secret ARN. The execution role needs permission
to retrieve that credential. Only use an `apiBase` endpoint you trust with the
provider credential.

Provider configurations support `temperature` (0-2), `topP` (0-1), and a positive
integer `maxTokens`, but individual models can reject optional fields entirely.
For example, Claude Sonnet 5 and 5.5 reject `temperature`; leave it unset for those models.
Check the selected model's parameter support before enabling tuning fields.
`maxTokens` inside the selected model configuration limits output for each model call. The top-level `maxTokens`
field applies across the invocation, which can make several model calls.

**Known live limitation:** the persisted Bedrock `additionalParams` path tested through
CloudFormation currently converts numeric JSON values to strings, causing runtime model calls
to fail type validation. The synthesized template retains the numbers; the exact service/provider
layer causing the conversion has not been isolated. Use the typed `maxTokens`, `temperature`, and
`topP` model fields for those settings, or numeric invocation-only overrides. String-only provider
metadata was tested separately. Do not assume arbitrary numeric provider JSON deploys losslessly
until this service issue is resolved; see the [verification report](harness-feature-parity.md).

For Bedrock:

```yaml
model:
  bedrockModelConfig:
    modelId: global.anthropic.claude-sonnet-5-5
    apiFormat: converse_stream
    maxTokens: 4096
```

For a direct OpenAI model:

```yaml
model:
  openAiModelConfig:
    modelId: gpt-6.1-sol
    apiFormat: responses
    apiKeyArn: arn:aws:bedrock-agentcore:us-west-2:123456789012:token-vault/default/apikeycredentialprovider/openai
```

For Gemini:

```yaml
model:
  geminiModelConfig:
    modelId: gemini-3.8-flash
    apiKeyArn: arn:aws:bedrock-agentcore:us-west-2:123456789012:token-vault/default/apikeycredentialprovider/gemini
    topK: 40
```

For LiteLLM, configure the customer's model gateway. The Harness CLI wizards and
model flags require the gateway's API base URL and a model alias configured on
that gateway. They add the `litellm_proxy/` prefix to the alias, unless it is
already present, so the SDK calls the gateway rather than the underlying
provider directly. No Bedrock-backed LiteLLM model is prefilled.

In `harness.yaml`, use the explicit proxy-prefixed alias:

```yaml
model:
  liteLlmModelConfig:
    modelId: litellm_proxy/my-model
    apiBase: https://models.example.com/v1
    apiKeyArn: arn:aws:bedrock-agentcore:us-west-2:123456789012:token-vault/default/apikeycredentialprovider/model-proxy
```

The credential is the gateway API key, not the upstream provider's API key.
The CLI requires the gateway credential because the LiteLLM proxy SDK path
requires credentials, even if the gateway's own authentication policy differs.
The gateway determines the upstream provider, which can still be Bedrock.

For project scaffolding:

```sh
agentcore add harness --name assistant \
  --model '{"provider":"lite_llm","modelId":"my-model","apiBase":"https://models.example.com/v1"}' \
  --api-key file://./gateway-key.txt
```

This narrows newly authored CLI configurations to gateway routing. Existing
Harness API/CDK configurations and files remain compatible with direct LiteLLM
SDK models. Reading, deploying, or exporting them does not rewrite the model;
an unchanged legacy model is also preserved during unrelated wizard updates.
Changing a LiteLLM model through the existing `--model` authoring path requires the gateway configuration.
Imperative `harness create`, `harness update`, and invocation also accept an explicit
`--native-model` alternative with the API's tagged-union shape. It preserves a native
LiteLLM provider-qualified model ID unchanged and leaves `apiBase` and `apiKeyArn` optional.
It is mutually exclusive with `--model`; existing gateway safeguards are not weakened.

Do not set `apiFormat` for `gemini` or `lite_llm`, or `topK` for other providers.
`apiBase` is supported by `openAiModelConfig` and `liteLlmModelConfig` only.
All four model configurations accept `additionalParams` for provider-specific options.
These parameters may override model request behavior; only supply trusted configuration.
When authoring a gateway model through the CLI, `additionalParams` cannot override
`model`, `api_base`, `base_url`, `custom_llm_provider`, `use_litellm_proxy`, or
`fallbacks`. Configure routing and fallbacks on the gateway instead.

See [Models and instructions](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/harness-models.html)
for provider behavior and supported API formats.

## System Prompt

Put the agent's instructions in `system-prompt.md`, next to `harness.yaml`.
Both deployment and local export use inline `systemPrompt` text when it is
provided. Otherwise, instructions come from `system-prompt.md` next to
`harness.yaml`. Prompt contents are not trimmed, and blank prompts are rejected.

Use one text block for inline instructions:

```yaml
systemPrompt:
  - text: |
      You are a concise assistant.
      Ask for clarification when a request is ambiguous.
```

`systemPrompt[0].text` is literal text, not a local filename. Do not set it to
`./instructions.md` or `file://instructions.md` expecting the file to be read.
Path-shaped inline values ending in `.md` or `.txt` are rejected by the current
schema. Use the conventional `system-prompt.md` file instead.

`agentcore add harness --system-prompt "Your instructions"` writes the supplied
text to `system-prompt.md`, leaving `systemPrompt` out of the generated YAML.

## Memory

Memory persists conversation events and can extract information for later
retrieval. It is separate from the conversation truncation settings that control
what fits in a model request.

Newly scaffolded harnesses use `memory: { managedMemoryConfiguration: {} }` unless another memory
configuration was supplied. Removing `memory` from an existing YAML file disables
memory. Reading the file never adds the scaffold default.

### Managed Memory

The Harness service creates and owns the memory:

```yaml
memory:
  managedMemoryConfiguration:
    strategies:
      - SEMANTIC
      - SUMMARIZATION
      - USER_PREFERENCE
      - EPISODIC
    eventExpiryDuration: 30
```

`strategies` is optional. When supplied, it must contain one to four entries,
not an empty list. `eventExpiryDuration` is event retention in days, from 3 to 365. Omit these fields to use service defaults. `encryptionKeyArn` can specify
a KMS key.

### Existing Memory

Use `name` for a memory declared in this project's `agentcore.json`:

```yaml
memory:
  agentCoreMemoryConfiguration:
    name: ConversationMemory
    messagesCount: 20
    retrievalConfig:
      topK: 5
      relevanceScore: 0.5
```

`messagesCount` controls how many recent memory messages are loaded. For a
project memory referenced by name, `retrievalConfig` applies the same retrieval
settings to its strategy namespaces. Set at least one of `topK` (a positive
integer) or `relevanceScore` (0-1).

Use `arn` for a memory outside the project:

```yaml
memory:
  agentCoreMemoryConfiguration:
    arn: arn:aws:bedrock-agentcore:us-west-2:123456789012:memory/ConversationMemory-abc123
    actorId: support-user
    messagesCount: 20
```

An explicit `actorId` scopes memory to that actor. Do not use a single fixed actor
for unrelated users who should have separate memory. Override it per invocation with
`--actor-id`, independently of Runtime end-user identity.

An ARN or name reference can instead supply the API's explicit namespace map:

```yaml
memory:
  agentCoreMemoryConfiguration:
    arn: arn:aws:bedrock-agentcore:us-west-2:123456789012:memory/ConversationMemory-AbCdEf1234
    retrievalConfig:
      /users/{actorId}/facts:
        topK: 5
        relevanceScore: 0.5
        strategyId: semantic-AbCdEf1234
```

Map values optionally contain integer `topK`, numeric `relevanceScore`, and string
`strategyId`; namespace keys are preserved verbatim. An explicit map needs no project
namespace discovery. `retrievalConfig: {}` is preserved as an empty map. The older flat
shorthand still requires a by-name reference, and cannot be mixed with namespace entries.
Managed-memory settings such as `strategies` and `eventExpiryDuration` do not belong under
`agentCoreMemoryConfiguration`. Export warns when it cannot preserve per-namespace tuning.

### Disabled Memory

```yaml
memory:
  disabled: {}
```

Omitting `memory` from the file has the same effect. Enabled memory incurs
AgentCore Memory charges. See
[Harness memory](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/harness-memory.html)
for service behavior.

## Tools and Tool Access

`tools` adds capabilities alongside the Harness's built-in shell and file
operations. Omitting it, or setting `tools: []`, adds no extra tools.
Give each entry a unique `name`.

The `type` uses an underscore-separated identifier, while its `config` key uses
camel case. They must match:

| `type`                       | `config` key               | Configuration                                          |
| ---------------------------- | -------------------------- | ------------------------------------------------------ |
| `remote_mcp`                 | `remoteMcp`                | Endpoint `url`, with optional `headers`                |
| `agentcore_gateway`          | `agentCoreGateway`         | `gatewayArn`, with optional `outboundAuth`             |
| `agentcore_browser`          | `agentCoreBrowser`         | Optional `browserArn`                                  |
| `agentcore_code_interpreter` | `agentCoreCodeInterpreter` | Optional `codeInterpreterArn`                          |
| `inline_function`            | `inlineFunction`           | `description` and `inputSchema` for a client-side tool |

Browser and Code Interpreter use service-provided resources when their
configuration is omitted:

```yaml
tools:
  - name: browser
    type: agentcore_browser
  - name: code_interpreter
    type: agentcore_code_interpreter
  - name: research
    type: remote_mcp
    config:
      remoteMcp:
        url: https://mcp.example.com/mcp
  - name: company_tools
    type: agentcore_gateway
    config:
      agentCoreGateway:
        gatewayArn: arn:aws:bedrock-agentcore:us-west-2:123456789012:gateway/company-tools-abc123
        outboundAuth:
          awsIam: {}
```

Remote MCP `headers` is a string-to-string map. Header values are configuration,
not a secret store. The service supports API-key provider references such as
`${arn:aws:bedrock-agentcore:...}` instead of a raw key.

Remote MCP also accepts `outboundAuth` with exactly one of `none: {}` or
`awsIam: { service: execute-api, region: us-west-2 }`. `service` is the SigV4 service name;
`region` is optional and defaults in the service to the harness Region. Requests are signed
with the execution role. The CLI cannot infer an endpoint's resource ARN or IAM actions
from its URL, so grant the required endpoint permissions separately. For a Lambda function
URL using `service: lambda`, this includes `lambda:InvokeFunctionUrl` and
`lambda:InvokeFunction` scoped to the function, with the function-URL conditions described
in the [security guide](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/harness-security.html).

Gateway `outboundAuth` chooses how the Harness calls the Gateway. Use exactly
one of `awsIam`, `none`, or `oauth`. For OAuth:

```yaml
tools:
  - name: company_tools
    type: agentcore_gateway
    config:
      agentCoreGateway:
        gatewayArn: arn:aws:bedrock-agentcore:us-west-2:123456789012:gateway/company-tools-abc123
        outboundAuth:
          oauth:
            providerArn: arn:aws:bedrock-agentcore:us-west-2:123456789012:token-vault/default/oauth2credentialprovider/company
            scopes: [tools.read]
            grantType: CLIENT_CREDENTIALS
```

OAuth also accepts `AUTHORIZATION_CODE`, `TOKEN_EXCHANGE`, a string map of `customParameters`,
and `defaultReturnUrl` (a URI of 1–2048 characters). The existing project shorthand
`USER_FEDERATION` remains accepted and is mapped to `AUTHORIZATION_CODE`, preserving existing
wizard submissions. **The service explicitly does not support `AUTHORIZATION_CODE` for
Harness outbound authentication to Gateway, even with `defaultReturnUrl`.** Accepting the shared
API/CloudFormation shape does not implement that flow; the legacy alias is retained only for
compatibility. See [HarnessGatewayOutboundAuth](https://docs.aws.amazon.com/bedrock-agentcore-control/latest/APIReference/API_HarnessGatewayOutboundAuth.html).
These settings do not replace the Gateway's caller authorization or the execution role's required permissions. Export warns rather than silently downgrading an OAuth
flow or dropping its callback URL.

An inline function declares a tool that your caller implements. It does not
upload a function to the Harness environment:

```yaml
tools:
  - name: approve_purchase
    type: inline_function
    config:
      inlineFunction:
        description: Request approval for a purchase.
        inputSchema:
          type: object
          properties:
            amount:
              type: number
          required: [amount]
```

Use an SDK caller or the CLI's `--messages` option to submit the matching tool result
in the same session. The CLI does not execute model-requested tools locally. See
[inline-function continuation](#per-invocation-overrides-and-inline-functions).

### Allowed Tools

`allowedTools` filters the tools the model can select. The generated file uses
`["*"]`, which allows all available tools. For a narrower selection:

```yaml
allowedTools:
  - "@builtin"
  - "@research/search"
```

`@builtin` allows the built-in tools. `@research/search` allows the `search`
tool from the tool entry named `research`. `@research` allows all tools from
that entry, and patterns such as `@research/read_*` select matching tools.

This is not an IAM policy and does not grant access to AWS resources. It also
does not restrict direct command execution through `harness exec`.
An explicitly supplied `allowedTools: []` is preserved by deployment. It selects no tools;
it is still not a substitute for IAM policy or a restriction on direct command execution.

See [Harness tools](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/harness-tools.html)
for tool behavior and allowlist patterns.

## Lifecycle Hooks

`hooks` is a persistent resource setting, not an invocation override. It uses the API's
`HarnessHook[]` shape:

```yaml
hooks:
  - beforeInvocation:
      name: validate_request
      target:
        lambda:
          arn: arn:aws:lambda:us-west-2:123456789012:function:validate-request:live
          timeoutSeconds: 5
          failureMode: deny
  - afterToolCall:
      name: notify_tool_result
      target:
        sns:
          arn: arn:aws:sns:us-west-2:123456789012:tool-events
  - afterInvocation:
      name: audit_invocation
      target:
        eventBridge:
          arn: arn:aws:events:us-west-2:123456789012:event-bus/harness-events
```

Each entry has exactly one event key: `beforeInvocation`, `afterInvocation`,
`beforeToolCall`, or `afterToolCall`. Each `target` has exactly one of `lambda`, `sns`, or
`eventBridge`. Names must be unique across all event types, 1–64 characters matching
`^[a-zA-Z0-9_-]+$`. A harness accepts at most 20 hooks; malformed unions and duplicate
names fail validation rather than losing fields.

Lambda returns `{"decision":"allow"}` or `{"decision":"deny","reason":"..."}`. Its optional
`timeoutSeconds` is 1–900 (service default 60); `failureMode` is lowercase `allow` or `deny`
(service default `deny`) for errors, timeouts, and invalid responses. The CLI does not fill
these defaults. Context truncation is delivered to the function and is not a failure-mode
trigger. Before-invocation deny stops the turn; before-tool deny skips the call;
after-tool deny keeps its result then stops; after-invocation decisions cannot retract output.
SNS and EventBridge are asynchronous notifications without decisions.

For a construct-managed execution role, deployment grants only `lambda:InvokeFunction`,
`sns:Publish`, or `events:PutEvents` on the configured target ARNs, including Lambda alias
or version qualifiers. Imported roles are immutable: their owner must attach those policies.
Cross-account targets additionally need resource policies permitting the execution role.

To replace hooks, edit the list and redeploy. To clear them, use `hooks: []` and redeploy.
Keep the explicit empty list when removing hooks. Live testing showed that the current
CloudFormation provider retains hooks when their property is omitted, even though the old IAM
grants disappear. The CLI refuses that transition when it can inspect a prior nonempty hook
configuration and asks for `hooks: []` instead. This does not introduce an empty default into
old projects. After a successful explicit clear, omission is safe; direct CDK callers must
also clear explicitly rather than assuming omission removes hooks. Projects with no hooks do
not acquire hooks by default. Deployment checks the synthesized template and refuses an L3
package that silently discards a configured hooks list. Install a release containing this
feature before using it; see the [capability and release audit](harness-feature-parity.md).

The imperative equivalent is:

```sh
agentcore harness create --name Hooked --execution-role-arn "$ROLE_ARN" \
  --hooks file://hooks.json --client-token "$(uuidgen)"
agentcore harness update --id "$HARNESS_ID" --hooks file://replacement-hooks.json
agentcore harness update --id "$HARNESS_ID" --max-iterations 8 # retains hooks
agentcore harness update --id "$HARNESS_ID" --hooks '[]'       # removes hooks
```

`hooks.json` contains the same list as the YAML `hooks` field. Inline JSON is also accepted;
stdin is not. The imperative automatically provisioned baseline role has **no hook-target
permissions**, and `harness update` never provisions or updates role policies. Supply a
suitably scoped role or have its owner grant the targets before invoking. `--client-token`
is available on all six harness/endpoint mutation commands; omit it to retain SDK-generated
idempotency tokens. It is not a persistent YAML field.

Hook-bearing harnesses cannot be exported as behaviorally equivalent code: export reports
unsupported lifecycle-hook behavior instead of silently dropping it.

## Skills

A skill is a directory containing instructions and, optionally, scripts and
supporting files. Tools give an agent capabilities. Skills explain when and how
to use them for a particular task.

Each skill has a `SKILL.md` file with a name and description in YAML frontmatter:

```markdown
---
name: refund-policy
description: Use when answering questions about refund eligibility.
---

# Refund Policy

Read references/policy.md before answering.
Ask for the purchase date if it is missing.
```

The directory can also contain `scripts/`, `references/`, and `assets/`.
The example above also needs `references/policy.md` in the skill directory.
The Harness exposes skill metadata to the model and loads full instructions
when needed. Adding a skill does not run every script it contains or grant
additional AWS permissions.

`skills` is a list of sources. You can mix source types, but each entry describes
one source. `skills: []` means no configured skill sources. Only use sources
whose instructions and scripts you trust.

### Git Skills

Use an HTTPS repository URL. `path` selects a directory inside that repository
containing `SKILL.md`. Omit `path` if the skill is at the repository root:

```yaml
skills:
  - git:
      url: https://github.com/anthropics/skills.git
      path: skills/docx
```

For a private repository, store its access token in an AgentCore Identity API-key
credential provider. The project deployment path resolves `auth.credentialName`
from the [project credentials](../command.md#agentcore-add-credentials) declared in
`agentcore.json`:

```yaml
skills:
  - git:
      url: https://github.com/example/private-skills.git
      path: skills/support
      auth:
        credentialName: github-token
        username: oauth2
```

`credentialName` is the project's logical credential name, not the token value.
`username` is optional and defaults to `oauth2` in the service. Deploy provisions
the project credential and supplies its ARN to the Harness.

Alternatively, use `auth.credentialArn` for an existing API-key credential provider.
Specify exactly one of `credentialName` or `credentialArn`. Construct-managed roles receive
credential access for the resolved provider; imported-role owners must grant it themselves.

### S3 Skills

Use `s3.uri` to point to a skill directory in S3:

```yaml
skills:
  - s3:
      uri: s3://your-skills-bucket/skills/company-style/
```

That prefix should contain `SKILL.md` and any supporting files. The Harness
execution role needs `s3:GetObject` and `s3:ListBucket` access. An encrypted
source may also require access to its KMS key.

### Filesystem Skills

A standalone `path` refers to a directory **inside the running Harness
environment**, not a directory on your development machine:

```yaml
skills:
  - path: /opt/skills/refund-policy
```

Include that directory in your custom container image, or prepare it in the
session before invoking the agent. For example, this Dockerfile instruction
copies a local skill into the image:

```dockerfile
COPY skills/refund-policy /opt/skills/refund-policy
```

The local `skills/refund-policy` directory must be in the Docker build context.
Adding `path` to `harness.yaml` alone does not upload it.

This is different from `git.url` plus `git.path`, where `path` is relative to the
Git repository. Use explicit `path`, `s3`, or `git` source objects.

### Bundled AWS Skills

`awsSkills` selects skills bundled with the managed Harness. `paths` accepts
relative paths or glob patterns from the
[AWS skills catalog](https://github.com/aws/agent-toolkit-for-aws/tree/main/skills):

```yaml
skills:
  - awsSkills:
      paths:
        - core-skills/aws-cdk
        - specialized-skills/operations-skills/*
```

Use `awsSkills: {}` to select all bundled AWS skills. Patterns must not start
with `/` or contain `..`. A pattern that matches no skills fails the invocation.

### Loading and Troubleshooting Skills

Skills are fetched on the first invocation of a session and reused within that
session. Start a new session when testing changes to a remotely hosted skill.
The environment needs network access to the Git or S3 source and any permissions
needed to retrieve it.

If a skill fails to load, check the source path, the presence of `SKILL.md`, the
execution role's access, and private Git credentials. For a filesystem source,
check the path inside the Harness environment rather than on your laptop.
For bundled AWS skills, check the catalog path and whether the environment
contains the bundle. Missing or inaccessible skill sources fail the invocation
rather than being silently skipped.

Exporting a Harness to a code-owned Runtime has additional limits: filesystem
skills are rejected, and bundled AWS skills are omitted with an explanation in
`EXPORT_NOTES.md`. S3 and Git sources are supported by the exporter. See
[Export a Harness](../command.md#agentcore-export-harness).

See [Harness skills](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/harness-skills.html)
and the [Agent Skills format](https://agentskills.io/specification) for source
behavior and skill authoring.

## Conversation Context and Invocation Limits

`truncation` controls the conversation sent to the model. It does not delete
events saved in Memory. The generated file selects `sliding_window`:

```yaml
truncation:
  strategy: sliding_window
  config:
    slidingWindow:
      messagesCount: 40
```

To summarize older messages instead:

```yaml
truncation:
  strategy: summarization
  config:
    summarization:
      summaryRatio: 0.3
      preserveRecentMessages: 10
      summarizationSystemPrompt: |
        Keep decisions, important facts, and unresolved questions.
```

`summaryRatio` is from 0 to 1. `preserveRecentMessages` is a nonnegative integer.
Summary instructions are inline text, not a local filename.
For `strategy: none`, omit `config`. A `sliding_window` strategy must use
`config.slidingWindow`, and `summarization` must use `config.summarization`.

The following limits apply to one invocation across all its model calls:

```yaml
maxIterations: 15
maxTokens: 20000
timeoutSeconds: 300
```

`maxIterations` limits agent-loop iterations, `maxTokens` limits total output
tokens, and `timeoutSeconds` limits invocation duration in seconds. Each is a
positive integer. Omitting one sends no override, not a promise of unlimited
execution. These limits are separate from `maxTokens` inside the selected model
configuration and from session lifetime.
See [Harness limits](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/harness-operations.html#harness-limits)
for service defaults and quotas.

## Per-Invocation Overrides and Inline Functions

Resource defaults in YAML take effect after deployment. The following flags instead affect
only one invocation, without rewriting YAML or updating the harness. They work with both
`agentcore harness invoke --id <id>` and `agentcore invoke --harness <name-or-id>`:

```sh
agentcore invoke --harness assistant --prompt 'Summarize this report briefly.' \
  --model '{"bedrockModelConfig":{"modelId":"us.anthropic.claude-haiku-4-5-20251001-v1:0","maxTokens":256}}' \
  --system-prompt 'Reply in one paragraph.' \
  --tools '[]' --skills '[]' --allowed-tools-json '[]' \
  --max-iterations 3 --max-tokens 256 --timeout-seconds 60 \
  --actor-id customer-42 --user-id signed-in-user-7 \
  --trace-parent 00-0123456789abcdef0123456789abcdef-0123456789abcdef-01 \
  --trace-state vendor=value --baggage team=support --json
```

Choose a model enabled in your account and Region. `--trace-id` additionally accepts an
X-Ray trace header; the other trace flags use the same names as Runtime invocation.
`--actor-id` scopes Memory operations and is independent of the Runtime end-user identity
`--user-id`. Do not put secrets or sensitive customer data in trace baggage.

Omission retains the service's configured defaults. Explicit empty JSON arrays are sent,
not treated as omission. `--allowed-tools` remains a repeatable string option;
`--allowed-tools-json '[]'` unambiguously sends an empty allowlist and is mutually exclusive
with it. `--system-prompt` is always literal text, even when it looks like JSON. Use the
mutually exclusive `--system-prompt-blocks '[{"text":"..."}]'` for the API content-block
list. JSON options accept inline JSON or `file://path`, not stdin. This leaves stdin
available for `--bearer-token -`. Prefer file/stdin bearer-token input to avoid shell history
and process-list exposure; the existing sensitive flag and CUSTOM_JWT behavior are unchanged.

Omit both `--prompt` and `--messages` to open the existing interactive chat. Supplying new
one-shot override flags without either input produces an error rather than silently
launching a chat that ignores them. These flags do not add fields to the create/update wizards.

### Inline-function continuation

Define a tool in `tools.json`:

```json
[
  {
    "type": "inline_function",
    "name": "lookup",
    "config": {
      "inlineFunction": {
        "description": "Look up an order status",
        "inputSchema": {
          "type": "object",
          "properties": { "orderId": { "type": "string" } },
          "required": ["orderId"]
        }
      }
    }
  }
]
```

Request a call and save the **completed** output:

```sh
agentcore harness invoke --id "$HARNESS_ID" --prompt 'Use lookup for order 42.' \
  --tools file://tools.json --allowed-tools '@lookup' --json > handoff.json
```

Wait for stream closure and inspect the final top-level `stopReason`. Act only on a valid
`tool_use` handoff, not merely a streamed tool request: a later hook may deny execution.
Validate the requested tool name and arguments in your application; the CLI never runs it
locally. Obtain `sessionId` and the matching `toolUseId` from the result's tool transcript
item, perform the approved external action, then write `result.json`:

```json
[
  {
    "role": "user",
    "content": [
      {
        "toolResult": {
          "toolUseId": "REPLACE_WITH_TOOL_USE_ID",
          "status": "success",
          "content": [{ "text": "Order 42 has shipped. Verified by the order system." }]
        }
      }
    ]
  }
]
```

Continue without a fabricated text prompt:

```sh
agentcore harness invoke --id "$HARNESS_ID" --session-id "$SESSION_ID" \
  --messages file://result.json --tools file://tools.json --allowed-tools '@lookup' --json
```

`--messages` and `--prompt` are mutually exclusive. Messages and their content blocks retain
order and structured JSON; status can be `success` or `error`. JSON result blocks use
`{"json":{"status":"shipped"}}`; the CLI preserves them without coercion. Live testing
currently encounters a service/runtime `content_type=<json_> | unsupported type` error for
JSON callbacks (also reproduced without the CLI); see the [verification report](harness-feature-parity.md).
Use a text result when appropriate rather than retrying a consumed pending result.
The API's binary
`reasoningContent.redactedContent` uses canonical padded base64 in CLI JSON and is decoded
to SDK bytes. Invocation tool overrides may need to be resubmitted on continuation.
Invocation hooks run again; the pending inline call's before-tool hook is not repeated,
and its after-tool hook receives the client-supplied result. That event does not attest
that the client actually performed an external action.

### Hook events and connection lifetime

JSON output adds `hookEvents` only when events occur. Each entry retains `hookEventId`,
`name`, `type`, and any service-supplied `decision` and `reason`. Repeated names are not
deduplicated. The final stop reason, including `hook_stopped`, remains intact. Events after
`messageStop`, or on error paths without one, are collected through stream closure.
If the SDK throws while iterating the stream, output preserves the events already received,
adds an `error` object and error transcript item, and the command exits nonzero. An error
response is not a valid inline handoff, regardless of an earlier stop reason.
Notification events confirm scheduled dispatch, **not** receipt by SNS/EventBridge consumers.

Harness invocation uses a 1,000-second socket idle timeout for both IAM and CUSTOM_JWT,
leaving margin for a synchronous Lambda hook configured for the 900-second maximum. This
also overrides the SDK's opt-in 900-second default (`AWS_ENABLE_DEFAULT_SOCKET_TIMEOUT_2026`)
without changing ordinary Runtime clients. Network intermediaries can still time out idle
connections. Configure operating-system TCP keepalive
below the intermediary's idle limit when needed; merely enabling keepalive is not enough.
`--timeout-seconds` limits the service agent loop, not an independently enforced local CLI
wall-clock deadline. See the [hook guide](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/harness-lifecycle-hooks.html).

## Environment and Containers

### Environment Variables

Values in `environmentVariables` must be strings. Quote numbers and booleans:

```yaml
environmentVariables:
  LOG_LEVEL: info
  FEATURE_ENABLED: "true"
  RETRY_LIMIT: "3"
```

These values are stored as plaintext configuration. Do not put API keys or
tokens here. Project deployment accepts at most 50 variables, with keys from
1 to 100 characters matching `[a-zA-Z_][a-zA-Z0-9_]*`. CDK enforces the
Harness CloudFormation value limit of 5000 characters. The previous shared deployment validator
limited these values to 2048; the Harness-specific limit now matches its schema.
There is also a **4,000-character aggregate Runtime environment limit**, counting keys,
values, and managed settings such as container URI, memory, and mount paths. A single
5,000-character value therefore cannot fit despite the per-field schema limit. Leave
headroom for managed settings; the service reports the computed total when it rejects a
configuration.

### Custom Containers

Omit both `dockerfile` and `environmentArtifact` to use the service-provided environment.
Set `dockerfile` to build a custom environment:

```yaml
dockerfile: Dockerfile
```

The path is relative to the directory containing `harness.yaml`. If supplied
through `agentcore add harness --dockerfile`, the CLI copies the file into the
harness directory as `Dockerfile`.

Alternatively, reference a pre-built ECR image:

```yaml
environmentArtifact:
  containerConfiguration:
    containerUri: 123456789012.dkr.ecr.us-west-2.amazonaws.com/my-harness:latest
```

Do not set both fields. Pre-built images must target `linux/arm64`. A custom
image supplies software and files for the managed agent, not a replacement
agent entrypoint. The Harness does not run the image's normal `ENTRYPOINT` or
`CMD`. See [Harness environment](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/harness-environment.html).

## Networking and Authentication

### Network Access

Omitting network settings uses PUBLIC mode. To use your VPC, set
`environment.agentCoreRuntimeEnvironment.networkConfiguration`:

```yaml
networkConfig:
  vpcId: vpc-0123456789abcdef0
environment:
  agentCoreRuntimeEnvironment:
    networkConfiguration:
      networkMode: VPC
      networkModeConfig:
        subnets:
          - subnet-0123456789abcdef0
        securityGroups:
          - sg-0123456789abcdef0
```

`subnets` and `securityGroups` are required in VPC mode. `vpcId` is additionally
required for Dockerfile builds because CodeBuild cannot infer it from subnets.
The build infrastructure must be able to reach its dependencies, and the running
environment must be able to reach models, tool endpoints, and skill sources.
Private Git repositories and other public endpoints require suitable egress.

Remove `networkModeConfig` and the project-only `networkConfig` when switching back to `PUBLIC`. Container builds in VPC
mode allow at most five security groups. Other configurations accept up to 16.
VPC container builds within a project share build infrastructure and must use
the same VPC.

### Caller Authentication

Omitting `authorizerConfiguration` uses AWS IAM caller authorization.
For JWT authentication, supply:

```yaml
authorizerConfiguration:
  customJWTAuthorizer:
    discoveryUrl: https://id.example.com/.well-known/openid-configuration
    allowedAudience:
      - my-harness-app
```

The discovery URL must use HTTPS and end in
`/.well-known/openid-configuration`. Set at least one of `allowedAudience`,
`allowedClients`, `allowedScopes`, or `customClaims` to restrict accepted tokens.
Private identity-provider endpoints can also use `privateEndpoint` and
`privateEndpointOverrides`. See the
[authorizer schema](../src/projectSchemas/auth.ts) for those advanced structures.
The schema and typed CloudFormation mapping accept `advertisedScopeMapping`, which maps validated
`allowedScopes` values to advertised OAuth scopes. **Live deployment is currently blocked:** the
backing Runtime service in the tested account/Region rejects this field as unsupported. Do not
configure it until that service support is available; synthesis is not evidence of runtime support.
The CLI does not silently drop the mapping. Ordinary JWT audience/client/scope validation works.
The Harness CloudFormation resource does not publish `certificateConfigurations` or
`allowedWorkloadConfiguration`, so they are not deployable YAML capabilities. A field in
a shared Runtime/Gateway API type does not imply Harness supports its use.
Remove `authorizerConfiguration` when using `AWS_IAM`.

Caller authentication is separate from the credentials the Harness uses to call
models, tools, or skill sources. For service authentication behavior, see
[Harness security](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/harness-security.html).

### Execution Role

Deployment creates an execution role when `executionRoleArn` is omitted.
To supply an existing role:

```yaml
executionRoleArn: arn:aws:iam::123456789012:role/MyHarnessRole
```

CDK cannot modify a supplied role. Add the required model, tool, skill-source,
storage, and lifecycle-hook permissions to that role yourself. Loading a skill or adding a tool
does not bypass IAM permissions or network restrictions.

## Connections

`connections` declares that this Harness reaches an AgentCore resource that is
**not** part of this project. Deployment adds least-privilege IAM for each target
to the Harness execution role. Access between resources declared in the same
`agentcore.json` is already implicit, so a connection is only needed for an
external ARN.

```yaml
connections:
  - id: shared-memory
    to:
      type: memory
      arn: arn:aws:bedrock-agentcore:us-west-2:123456789012:memory/SharedMemory-abc123
      namespaces:
        - /users/{actorId}/facts
    access: read
    description: Facts curated by the platform team.
```

Each entry needs `to`. `id` is optional and matches
`[a-zA-Z][a-zA-Z0-9_-]{0,63}`. `access` is `read` or `readwrite`. `description`
is at most 200 characters. There is no `from` field: the enclosing Harness is
always the source.

`to.type` selects the target, and each type takes its own fields:

| `to.type`         | ARN                            | Target options                                            |
| ----------------- | ------------------------------ | --------------------------------------------------------- |
| `memory`          | required, `:memory/`           | `namespaces`: namespaces to retrieve from                 |
| `gateway`         | required, `:gateway/`          | `outboundAuth`: `awsIam`, `none`, or `oauth`              |
| `runtime`         | required, `:runtime/`          | `exec`: boolean, also allow exec/code execution           |
| `browser`         | optional, `:browser/`          | omit the ARN to use the service-provided browser          |
| `codeInterpreter` | optional, `:code-interpreter/` | omit the ARN to use the service-provided code interpreter |

For an external Gateway, `outboundAuth` is how this Harness authenticates
**outbound** to that Gateway. It is not the Gateway's own inbound authorizer:

```yaml
connections:
  - to:
      type: gateway
      arn: arn:aws:bedrock-agentcore:us-west-2:123456789012:gateway/partner-tools-abc123
      outboundAuth:
        oauth:
          providerArn: arn:aws:bedrock-agentcore:us-west-2:123456789012:token-vault/default/oauth2credentialprovider/partner
          scopes: [tools.read]
          grantType: CLIENT_CREDENTIALS
```

Connection `grantType` accepts `CLIENT_CREDENTIALS`, `AUTHORIZATION_CODE`, or
`TOKEN_EXCHANGE`, and `oauth` also takes a string map of `customParameters`.
These native grant types also work in an `agentcore_gateway` tool's `outboundAuth`; tool
configuration additionally retains the legacy `USER_FEDERATION` alias. A tool entry makes a
Gateway's tools available to the model; a connection only grants access to an
external resource. Declaring a connection does not add a tool.

See the [connection schema](../src/projectSchemas/connections.ts) for the exact
ARN patterns and field constraints.

## Session Lifetime and Storage

`environment.agentCoreRuntimeEnvironment.lifecycleConfiguration` controls the lifetime of the underlying Runtime session, not
the duration of a single invocation:

```yaml
environment:
  agentCoreRuntimeEnvironment:
    lifecycleConfiguration:
      idleRuntimeSessionTimeout: 900
      maxLifetime: 28800
```

Both values are seconds, from 60 to 28800. `idleRuntimeSessionTimeout` cannot
exceed `maxLifetime`.

Session storage preserves files across stop/resume cycles for the same session
ID and does not require VPC mode:

```yaml
environment:
  agentCoreRuntimeEnvironment:
    filesystemConfigurations:
      - sessionStorage:
          mountPath: /mnt/session
```

EFS and S3 Files mounts use existing access points and require VPC mode:

```yaml
environment:
  agentCoreRuntimeEnvironment:
    networkConfiguration:
      networkMode: VPC
      networkModeConfig:
        subnets:
          - subnet-0123456789abcdef0
        securityGroups:
          - sg-0123456789abcdef0
    filesystemConfigurations:
      - efsAccessPoint:
          accessPointArn: arn:aws:elasticfilesystem:us-west-2:123456789012:access-point/fsap-0123456789abcdef0
          mountPath: /mnt/shared
      - s3FilesAccessPoint:
          accessPointArn: arn:aws:s3files:us-west-2:123456789012:file-system/fs-0123456789abcdef0/access-point/fsap-0123456789abcdef0
          mountPath: /mnt/data
```

The file supports at most two EFS and two S3 Files mounts. Each mount path must
have exactly one directory under `/mnt`, such as `/mnt/shared`, and be unique
across session storage, EFS, and S3 Files. Do not reuse a path with only a trailing
slash added. These settings mount filesystems, not AgentCore conversation Memory.
See [Runtime filesystem configuration](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-filesystem-configurations.html)
for networking and access-point prerequisites. The SDK's shared filesystem union also models
`s3BucketMount` and `capacityProviderVolume`, but the Harness CloudFormation registry does
not publish those members. Project deployment cannot support them without deployment drift;
no custom-resource or out-of-band API workaround is used here.

## Tags

```yaml
tags:
  team: support
  environment: development
```

Tag values are strings. Keys are 1-128 characters, values are at most 256
characters, and `aws:` is reserved. Project and resource tags are merged during
deployment, with resource values taking precedence. The merged resource tag set
must stay within the 50-tag limit.

## Validation

Malformed YAML, duplicate keys, and schema violations fail the read.
Unknown root fields and model variants are rejected. Nested configurations use
their existing validation rules. Use the names and nesting shown in this guide.

Free-form maps such as headers and tool input schemas accept user-defined keys.
Tags and environment variables have their own key and value constraints.
Build, deploy, and export do not rewrite harness YAML or remove its comments.
The project registry in `agentcore.json` uses schema version 2. Deployment targets,
JSON CLI flags/output, and service payloads do not use YAML.
