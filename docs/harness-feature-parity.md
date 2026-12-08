# Harness capability audit and verification

This change covers imperative Harness commands and project deployment. **Implementation, synthesis,
and live behavior are separate results.** In particular, live JSON inline-function callbacks currently
fail in the service/runtime, even without the CLI; this is not a fully verified release claim.

## Sources

Audited against the public references and their nested types on 2026-12-07:

- [CreateHarness](https://docs.aws.amazon.com/bedrock-agentcore-control/latest/APIReference/API_CreateHarness.html),
  [UpdateHarness](https://docs.aws.amazon.com/bedrock-agentcore-control/latest/APIReference/API_UpdateHarness.html),
  [InvokeHarness](https://docs.aws.amazon.com/bedrock-agentcore/latest/APIReference/API_InvokeHarness.html).
- [Harness guide](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/harness.html),
  [hooks](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/harness-lifecycle-hooks.html),
  [models](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/harness-models.html),
  [tools](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/harness-tools.html),
  [memory](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/harness-memory.html),
  [environment](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/harness-environment.html),
  [operations](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/harness-operations.html),
  [security](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/harness-security.html).
- AWS CLI [create-harness](https://docs.aws.amazon.com/cli/latest/reference/bedrock-agentcore-control/create-harness.html)
  and [update-harness](https://docs.aws.amazon.com/cli/latest/reference/bedrock-agentcore-control/update-harness.html).
- Installed control/data JavaScript SDKs **3.1181.0**, synchronized with `bun install --frozen-lockfile`.
- Live CloudFormation registry `AWS::BedrockAgentCore::Harness` in `us-west-2`, not just the CDK L1.

Absence of an AWS CLI `invoke-harness` command was not used to infer API support.

## Capability matrix

Initial categories: **1** already supported; **2** existing JSON/YAML path needing documentation or
coverage; **3** implementation gap; **4** API/resource-model limitation. “Implemented” means code and
automated coverage, not that every provider/target combination has been exercised live.

| Capability / source                                                     | Initial | Imperative result                                                                                                     | YAML / deployment result                                                                                                  |
| ----------------------------------------------------------------------- | ------- | --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Model, instructions, tools, skills, limits (create/update models)       | 1       | Existing defaults/JSON flags retained                                                                                 | Existing normalized YAML; no wizard changes                                                                               |
| Memory, truncation, container, network/lifecycle, environment variables | 1       | Existing JSON and PATCH wrappers retained                                                                             | Existing resource mappings retained                                                                                       |
| Lifecycle hooks (`HarnessHook`, hook guide)                             | 3       | `--hooks` inline/file JSON; omit/replace/clear semantics                                                              | Strict four-event/three-target unions, encoding, typed L1 mapping, scoped grants, exact post-synth guard                  |
| Idempotency tokens (six mutation request types)                         | 3       | `--client-token` on create/update/delete and endpoint create/update/delete; SDK generation retained on omission       | Transport metadata, not a persistent property                                                                             |
| Remote MCP SigV4 (`HarnessRemoteMcpConfig`)                             | 2/3     | Existing JSON already supported `outboundAuth`                                                                        | Added `awsIam`/`none` validation and typed mapping; arbitrary endpoint IAM remains customer-owned                         |
| Provider `additionalParams`; OpenAI `apiBase`                           | 2/3     | Existing JSON preserved; native-model validation covers current members                                               | All four providers retain parameters; OpenAI custom endpoint mapped and guarded                                           |
| Native LiteLLM (`HarnessLiteLlmModelConfig`)                            | 3       | Explicit `--native-model`; legacy `--model` gateway safeguards unchanged                                              | Native API-shaped YAML stays unmodified; wizard gateway behavior unchanged                                                |
| Gateway OAuth grant/return URL (`OAuthCredentialProvider`)              | 2/3     | Existing API JSON retained                                                                                            | Native enum values and `defaultReturnUrl` retained; legacy `USER_FEDERATION` alias preserved; service caveat below        |
| Namespace memory retrieval (`HarnessAgentCoreMemoryRetrievalConfig`)    | 2/3     | Existing API JSON retained                                                                                            | Exact namespace maps including `strategyId` and `{}` now reach CFN; old by-name flat shorthand retained                   |
| Direct Git skill `credentialArn` (`HarnessSkillGitAuth`)                | 2/3     | Existing API JSON retained                                                                                            | Fixed L3 resolution/grants; project credential names still work                                                           |
| JWT advertised scope mapping (`CustomJWTAuthorizerConfiguration`)       | 2/3/4   | API-shaped JSON retained; backing Runtime rejects this field                                                          | Schema and typed mapping present, but **live deployment is blocked by the service**                                       |
| Explicit empty allowlist/filesystem list                                | 3       | Invocation empty allowlist supported unambiguously                                                                    | Empty values retained; old-L3 empty-allowlist loss fails closed                                                           |
| Harness environment values above the old 2048 limit                     | 3       | Existing API JSON supports larger values                                                                              | L3 uses the published 5000 per-value cap; a 3000-character value deployed and was observed in exec; aggregate limit below |
| Per-turn model/prompt/tools/skills/allowlist/limits (`InvokeHarness`)   | 3       | New flags on direct and delegated invocation; no defaults injected                                                    | Request overrides, not new persistent YAML fields                                                                         |
| Structured messages and inline results (`HarnessMessage`)               | 3       | Ordered `--messages`, text/JSON results, canonical base64 for SDK binary reasoning                                    | Invocation-only; live JSON callback blocker below                                                                         |
| Memory actor (`InvokeHarness.actorId`)                                  | 3       | `--actor-id`, independent of `--user-id`                                                                              | Per-request override of existing memory actor configuration                                                               |
| Tracing (`InvokeHarness` headers)                                       | 3       | Runtime-compatible trace flags                                                                                        | Transport metadata, not YAML                                                                                              |
| Hook events and final stop reason (`InvokeHarnessStreamOutput`)         | 3       | Additive `hookEvents`; duplicates and post-stop events retained; SDK iterator errors preserve output and exit nonzero | Invocation output                                                                                                         |
| Long synchronous hook connections                                       | 3       | Separate IAM/JWT Harness clients use 1,000-second socket idle timeout                                                 | No new persisted setting                                                                                                  |
| S3 bucket mounts / capacity-provider volumes (shared filesystem type)   | 2/4     | SDK can serialize the shared API members; not proof of Harness availability                                           | Harness CFN filesystem union lacks both; no drift-producing workaround                                                    |
| JWT certificate/workload settings (shared authorizer type)              | 2/4     | Shared SDK members exist; workload restriction is documented Runtime-only                                             | Harness CFN lacks both; unsupported YAML rejected                                                                         |
| Invoke-time hooks, memory configuration, truncation                     | 4       | Not members of `InvokeHarness`; no invented overrides                                                                 | Configure supported resource defaults instead                                                                             |
| Console-only connector/web-search/web-answer tool variants              | 4       | Not members of `HarnessToolConfiguration`; use supported integrations/selectors                                       | No invented tool variants                                                                                                 |

The project format still deliberately represents persistent `systemPrompt` as one literal text
block (or `system-prompt.md`). Invocation has a separate full `--system-prompt-blocks` alternative.
Existing YAML file-path/prompt validation and wizard behavior are unchanged.

## Deployment boundaries and release sequence

### Minimum L1 evidence

Inspected released npm tarballs for `aws-cdk-lib` 2.269.0 through 2.278.0; there are no intervening
patch releases in those lines. Line references below are in
`aws-bedrockagentcore/lib/bedrockagentcore.generated.d.ts` from those tarballs.

- **2.273.0 is the first hooks-capable L1.** Versions through 2.272.0 lack it. In 2.273.0:
  `HarnessHookProperty` at 6211; event members at 6217/6223/6229/6235;
  `HarnessHookTargetProperty` at 6265; Lambda at 6292, `failureMode` at 6306,
  `timeoutSeconds` at 6314; SNS at 6323; EventBridge at 6338; `CfnHarnessProps.hooks` at 6629.
- **2.278.0 is selected for this change**, because remote MCP `outboundAuth` is absent through
  2.277.0. In 2.278.0: `HarnessRemoteMcpConfigProperty` at 6488, `outboundAuth` at 6498,
  its union at 6511, IAM provider at 6532, `region` at 6538 and `service` at 6544.
- Gemini parameters, OpenAI base URL and JWT scope mapping first appear in 2.275.0, so they do
  not require a higher floor. Hooks use the typed property, not an override. Existing unrelated
  property overrides remain in place.

The L3 dev and peer floors are both `^2.278.0`, with its npm lock regenerated. The CLI's vended
app uses `~2.278.0`. The new assembly is **schema 55.0.0**: the old `aws-cdk` 2.1126.0 and
`@aws-cdk/toolkit-lib` 1.38.2 cannot read it (maximum 54). Therefore the vended CDK CLI also moves
to **~2.1149.0** and the root Toolkit to **1.43.0**. Both were tested against a real generated
assembly, including `Toolkit.fromAssemblyDirectory(...).produce()`.

Actual live deployment found a second reader: Toolkit's locked `cdk-assets-lib` 1.4.17 still
rejected schema 55 during asset publication. The Toolkit-scoped override now selects **1.5.1**,
the first release using assembly API 2.5/schema 55 (1.5.0 still uses schema 54). A regression test
loads an asset manifest through the Toolkit's actual resolved dependency, and subsequent live
publishing/deployment passed. Toolkit still declares `^1`; verify this resolved asset-reader
floor in release/install checks rather than testing assembly loading alone.

The deepest installed path was remeasured with those dependencies: still **155 characters**
below the project root. The Windows root limit remains 104 characters. A no-new-fields template
comparison changed only CDK metadata, not workload resources or outputs. The upstream L2 also
changes an unbound Gateway's default trust policy to one gateway-scoped statement; the L3 test
now asserts that precise policy. Mixed-resource projects should review that IAM diff during the
library upgrade; it is not a Harness resource replacement.

### Unreleased L3 integration

The locally packed package remains `@aws/agentcore-cdk@1.6.0`, deliberately the same version as
the registry release. The tested artifact is distinguished by its integrity, not its version:

```text
aws-agentcore-cdk-1.6.0.tgz
SHA256 a3d440efd39a3aedfeb6ee213b127e754752d9acc66181f6fd7d06bf59c92291
sha512-2gkL9v4Iinq1wePAo4czaYA4k9XsOpXUT56HHXlzi8UPK/bxAD1NwrvTqv0eFeDWVWK4AIiZqZaO9HIrnxWlVA==
```

Provider and environment tests installed this final runtime revision. Earlier lifecycle/MCP tests
used the preceding artifact, SHA256 `9755082bcf977030427d104ee2ba7ea25745e08863b98dc34ce3abb6d20777db`,
before the Harness environment-cap fix. Both artifacts retain package version 1.6.0; their actual
lockfile integrity and installed `dist`, not that version, identify the tested code. Later README
clarifications record live service findings, without changing the tested construct runtime.
The generated applications resolved `aws-cdk-lib` 2.278.0. Real dependency synchronization upgraded the old
`~2.269.0` pin while retaining the explicit `file:` override. No local paths or tarballs are
committed as dependencies.

Release in this order:

1. Release the L3 changes with the new peer floor (expected next minor **1.7.0**, subject to the
   release owner's actual version selection). Nothing was published by this task.
2. Let `scripts/sync-vended-cdk.ts` update the CLI's L3 pin to that released version in the release
   workflow. **This feature change leaves the L3 pin at 1.6.0.**
3. Ship the CLI changes with the manual library/CDK CLI/Toolkit pins and compatible asset publisher above. Until then, newly
   configured features fail closed when the installed package discards them.

No `CdkFeature` version threshold or `CDK_FEATURE_RELEASES` entry was added: the implementation
checks exact synthesized properties, including explicit empty hook/allowlist values, rather than
inventing an unpublished version number. Checks use registry identities and project-tagged stacks,
so unrelated custom stacks are not required to contain harnesses. Harness YAML is read once per
command and the validated snapshot is passed to the backend. Live testing also showed that simply
removing `hooks` from the template retains service hooks while removing their IAM grants. The CLI
now refuses that transition when the prior template has nonempty hooks: use explicit `hooks: []`.
This avoids adding an empty default to every old project. Whole-resource deletion and omission
after an explicit clear remain allowed. Without GetTemplate permission, the existing inspection
warning also states that hook-removal checks are unavailable. Direct CDK callers must likewise
retain an explicit empty list for removal.

### Precise unsupported cases

- The Harness CFN `FilesystemConfiguration` union publishes only `SessionStorage`,
  `EfsAccessPoint`, and `S3FilesAccessPoint`, not `S3BucketMount` or `CapacityProviderVolume`.
- The Harness CFN JWT authorizer lacks `CertificateConfigurations` and
  `AllowedWorkloadConfiguration`. The latter's API documentation further restricts it to Runtime
  targets at launch. Its discovery URL pattern is narrower than the shared SDK type:
  `/.well-known/openid-configuration`, not `oauth-authorization-server`.
- [HarnessGatewayOutboundAuth](https://docs.aws.amazon.com/bedrock-agentcore-control/latest/APIReference/API_HarnessGatewayOutboundAuth.html)
  explicitly says outbound `AUTHORIZATION_CODE` is unsupported for Harness-to-Gateway, even with
  `defaultReturnUrl`. Schema/CFN enum presence is not a claim that this flow works. Existing legacy
  alias acceptance is retained for compatibility.
- No `AwsCustomResource`, out-of-band resource mutation, or property override is used to bypass a
  missing Harness resource property.

## Automated verification

CLI gates on the integrated source:

| Check                   | Result                                                            |
| ----------------------- | ----------------------------------------------------------------- |
| `bun test`              | **7,394 passed, 6 skipped, 1 unrelated failure** across 382 files |
| `bun run typecheck`     | Passed                                                            |
| `bun run lint:check`    | Passed                                                            |
| `bun run format:check`  | Passed                                                            |
| `bun run build`         | Passed; tested via Node entry point                               |
| `bun run audit`         | Passed; no vulnerabilities                                        |
| `bun run secrets:check` | Passed                                                            |

The one unit failure is `boxProfileResolver.test.ts`, “the box on PATH … resolves a profile into
the rules the tests fake.” It also fails on an isolated clean **71bc7608** worktree with the same
installed `box 0.1.11-preview.10`: 32 passed, 1 failed. Its output lacks the expected
`metadata_hosts` policy. No Box source or test was changed to hide it.

L3 gates: `npm run typecheck`, `lint`, `format:check`, `npm test`, `build`, `secrets:check`, and
`security:audit` all passed. **1,697 tests in 75 files passed**; lint reports nine warnings and no
errors; the production audit reports no vulnerabilities.

Coverage includes actual SDK serialization and event-stream decoding, both invocation entry points
and authentication modes, omitted/empty options, files and conflicts, hook unions/constraints,
YAML round trips, scoped grants, imported roles, export warnings, old-L3 loss detection, and
unchanged create/update wizard submissions. `command.md` and TUI screen/form/navigation source
files were not changed.

## Live AWS verification

Tests use **account 501930284170, us-west-2**, the assumed Admin identity, uniquely named resources,
small token/time budgets, isolated temporary projects and a per-run resource ledger. The test
session's credential expiration was checked without printing credentials. The dedicated Vitest
configuration does not load the general stale-stack sweep; existing bootstrap infrastructure is
not deleted. Reproduction commands are in [the E2E guide](../e2eTest/README.md#harness-feature-parity-isolated-live-aws).

Built Node bundle revisions were recorded rather than treating evolving runs as one immutable
artifact. Initial checks used `02d7860e56c8868ee044c71491666fb2742dd1655d28f1bf51b8f7a09cf7ce57`;
the asset-publisher fix used `733d297c9cc581a8f564dde073b09b819c4cf73cb423147d14ffbc9d057bed6e`.
The final hook-omission guard bundle is:

```text
0c74b15ba2547ff6facf38aa4f7e7e9301c5243bfc2fbfdba29daa9f53b2eed9
```

Every command used `node dist/index.js`, never Bun source. Current-SDK/built-CLI reads are required:
AWS CLI 2.38 silently drops newer remote-MCP authentication members from GetHarness responses.

### Confirmed service blocker: JSON inline-function results

The first live run obtained a valid `tool_use` handoff and submitted a matching native JSON
`toolResult` in the same session. The service returned:

```text
RuntimeClientError: content_type=<json_> | unsupported type
```

A fresh-session direct AWS SDK reproduction, without CLI request construction, failed identically.
The result had already been consumed: retrying it reported no pending handoff. The CLI preserves
JSON rather than flattening it into text. The default repeatable test uses a text result; the JSON
case records either a future successful continuation or this explicit service blocker.

That live failure also exposed a CLI output-loss bug, now fixed and covered with real SDK
EventStreamCodec tests: iterator exceptions retain prior tool-result and after-invocation hook
events in JSON, add an error field, and exit nonzero. Such output is not a valid handoff.

### Additional live service findings

- **Persisted numeric provider JSON is not lossless.** The template contained numeric
  `inferenceConfig.maxTokens: 256` and `temperature: 0`; current-SDK GetHarness returned strings.
  Invoking those defaults failed type validation; the same numeric invocation override succeeded.
  The exact CFN-provider versus control-plane layer was not isolated. String-only provider metadata
  and the typed numeric model fields worked. No string-to-number guessing or out-of-band mutation
  was added as a workaround.
- **Advertised JWT scope mapping is rejected by the backing service.** The expected
  `AdvertisedScopeMapping` was present in the template, but creation failed with
  `advertisedScopeMapping is not supported in CustomJWTAuthorizerConfiguration`
  from `BedrockAgentcoreRuntimeControl` (HTTP 400, request
  `647b0e93-28d0-4c0b-bfe8-fa7972989a28`). A separate, explicitly labeled control without that field
  deployed and invoked successfully. Backend support in the target Region/account is required;
  the configured field is not silently dropped.
- **Environment limits are compositional.** A 5,000-character value passed the published
  per-field schema but failed the Runtime's 4,000-character aggregate environment limit, including
  keys and managed settings (5,043 computed characters in the test). A 3,000-character value
  deployed and `harness exec` observed all 3,000 characters. This is an additional service limit,
  not evidence that the full per-field maximum fits an actual harness.
- An optional negative Cognito ID-token probe returned HTTP 500 with `WWW-Authenticate: Bearer`,
  rather than the expected 401/403. It was not independently reproduced or root-caused, and is not
  counted as proof of mapped-scope behavior or a new CLI authentication regression.

### Observed live results

| Scenario                                                                          | Result                                                                                                                                                |
| --------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Imperative hooks create, replace, unrelated-update retention, explicit `[]` clear | Verified against actual service state                                                                                                                 |
| Lambda allow/deny, invocation stop, tool-call hooks and post-stop events          | Verified; exact IDs/types/decisions/reasons retained                                                                                                  |
| SNS/EventBridge receipt                                                           | Verified independently via SQS and correlated hookEventIds                                                                                            |
| Direct/delegated overrides, unchanged defaults/YAML, native LiteLLM → Bedrock     | Verified with built Node calls                                                                                                                        |
| Structured text-result continuation                                               | Actual `tool_use` → matching result → `end_turn`; after-tool hook observed                                                                            |
| Structured JSON-result continuation                                               | **Service-blocked**, independently reproduced; CLI retains error-path hook events and exits nonzero                                                   |
| Actor/user separation                                                             | Five Memory events under override actor, none under runtime user                                                                                      |
| Tracing                                                                           | Requested root trace ID/session correlated with 13 real spans using CloudWatch-backed trace retrieval                                                 |
| CUSTOM_JWT changed inputs                                                         | Verified with owned Cognito fixtures, structured messages and overrides                                                                               |
| Old L3 refusal / old CDK pin sync / no-hooks baseline                             | Verified; upgraded harness/runtime IDs remained stable                                                                                                |
| Declarative hook execution and replacement                                        | Verified through exact packed L3 and generated-role Lambda/SNS/EventBridge grants                                                                     |
| Declarative removal by omission                                                   | Observed retention bug; CLI now requires an explicit clear instead of silently deploying that transition                                              |
| Remote MCP SigV4                                                                  | Real AWS_IAM Lambda URL MCP invoked through both entry points; SQS identified the exact execution role; unsigned control returned 403                 |
| Nonempty skill override                                                           | Session-seeded SKILL.md loaded/read; random fixture code returned; persistent configuration unchanged                                                 |
| Exact memory namespace map / strategy ID                                          | Deployed, retained at READY, and used during successful invocations; not a seeded long-term-record retrieval correctness test                         |
| OpenAI custom `apiBase`                                                           | Deployed and invoked through both entry points against an owned compatible Lambda endpoint; key hash, path, model and metadata independently observed |
| Gemini additional parameters                                                      | READY configuration retention verified; **real Gemini inference not tested**                                                                          |
| JWT advertised scope mapping                                                      | **Backing-service rejection**, as above                                                                                                               |
| Environment value above former 2048 cap                                           | 3,000 characters verified in deployed configuration and running environment                                                                           |

Trace-state/baggage and runtime-user headers were accepted and SDK-serialization tested; their
individual values were not independently surfaced in trace metadata. The tracing claim is root-ID
and session correlation, not an assertion that every header was observable.

The additional MCP/skill/map suite passed **3/3**. The environment success case passed **1/1**.
The original main suite was not green: it found the JSON callback defect, used an older AWS CLI
reader that hid a newer field, and encountered a readiness failure after a controlled recovery
pause. Independent built-Node checks and captured manual commands establish the positive results
above. The provider suite's core assertions passed in the explicit control, but its overall result
remained failed because of the optional negative-token probe. These failures were not hidden by
relabeling those entire suites as passed.

The final omission-guard plus explicit-clear regression **passed 1/1** (the other three cases were
intentionally excluded by its selector). It used the final `a3d440…` L3 artifact and `0c74b1…`
Node bundle, verified a 3,000-character environment value alongside hooks, rejected omission
before deployment, then deployed `hooks: []`. Service hooks cleared, the same Harness/Runtime IDs
were retained, invocation resumed with `end_turn`, and obsolete Lambda IAM grants disappeared.
All 21 resource-ledger entries were deleted; parent verification also removed the two exact owned
template object versions and checked endpoint/workload-identity absence.

Remaining prerequisites: an authorized token-exchange-capable OAuth provider, subject JWT and
compatible Gateway for TOKEN_EXCHANGE/defaultReturnUrl; a genuine Gemini provider credential for
Gemini inference; and service fixes/support for the JSON callback, numeric persistence and JWT
mapping blockers. No unrelated third-party credentials were reused.

## Reproduction and evidence

Run after `bun run build`, with the exact locally packed L3 path and an explicitly authorized
account/Region. The [E2E guide](../e2eTest/README.md#harness-feature-parity-isolated-live-aws)
provides all opt-in variables. Principal selectors executed were:

```sh
bunx vitest run --config vitest.harness-parity.config.ts
bunx vitest run --config vitest.harness-parity.config.ts \
  --testNamePattern='declarative explicit hook removal'
bunx vitest run --config e2eTest/harness/additional-parity.config.ts
bunx vitest run --config vitest.harness-env.config.ts
bunx vitest run --config e2eTest/harness/provider-parity.config.ts
```

Evidence from this execution is under `/tmp/harness-parity-research/`, with exact numbered
commands/results, lockfile integrity, templates, request IDs, assertions and ledgers. Key records:

- `live-result.md`: original lifecycle/identity/tracing results and service failures; its proposed
  unconditional empty-hook default was **not adopted**. The later CLI guard preserves old projects.
- `live-run-3/omission-guard-passed.json`, `omission-removal-passed.json`,
  `omission-removal-template.json`: final guarded, explicit-clear regression.
- `additional-live-result.md`: 3/3 real MCP/skill/memory-map tests and independent receipts.
- `provider-live-result.md`: custom OpenAI endpoint positives, READY Gemini retention, mapped-JWT
  rejection and the untriaged negative-token probe.
- `env-live-run2/ledger.json`: final-package 3,000-character deployment and exec assertion;
  `env-live-run1/runner.log` records the aggregate-limit rejection, not a successful 5,000 test.
- `final-resource-audit.json`: final cross-run absence audit.

### Cleanup

Final audit verified **17 owned or intent-only stacks absent**, with no remaining harnesses under
any of the **10 test-run prefixes**. Per-run checks also cover runtimes, DEFAULT endpoints,
workload identities, roles/policies, Lambda URLs/functions, queues, SNS/EventBridge resources,
Memory, Cognito, the throwaway Identity provider/managed secret, and owned log groups. Exact owned
S3 template-object versions/delete markers were removed, not the shared bucket or other projects'
objects. No test AWS resources remain and no resource cleanup commands are outstanding.

Shared CDKToolkit is unchanged (`LastUpdatedTime: 2026-09-04T04:10:03Z`). Existing shared metrics
and traces follow normal service retention; shared observability infrastructure was not deleted.
Temporary bearer/password files were cleared or deleted. The isolated AWS credential file was
removed after every test and the final audit finished (`credential-cleanup.txt`). Local evidence/projects remain in
`/tmp` for inspection; no local dependency overrides or packed artifacts are committed.

**Handoff status:** implementation and substantial live coverage are delivered, but this is **not
fully verified feature parity** while the documented service blockers and the explicitly untested
real Gemini/OAuth token-exchange scenarios remain.

See [Harness project configuration](harness-project-configuration.md) for copy-pasteable hook YAML,
imperative hook updates, overrides, tracing, and safe inline-function continuation examples.
