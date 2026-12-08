# End-to-end tests

The e2e suite deploys and invokes real AgentCore resources. Run it with AWS credentials:

```sh
bun install
bun run build
export AGENTCORE_CLI_PATH="node $PWD/dist/index.js"
bun run test:e2e
```

To run tagged tests:

```sh
bun run test:e2e -- --tagsFilter='runtime || canary'
```

Set `AGENTCORE_CLI_PATH` to use a different executable. The value is split on whitespace and is not
run through a shell, so paths containing spaces, quoting, and shell syntax are not supported:

```sh
AGENTCORE_CLI_PATH=/path/to/agentcore bun run test:e2e
```

The `box` tests cover the Strands Box templates, which run their agent in a box. They deploy and
invoke each one on AgentCore Runtime, and run `agentcore dev` with one local invoke for each. They
are optional and need a `box` on your PATH: `create` checks for one for a CodeZip box template, and
`build` and `deploy` run `box profile show` for every Box template, the container one too. Without
one, they skip. box ships only arm64 builds, so in CI only the macOS runner (Apple silicon) and the
Linux arm64 runner (`ubuntu-24.04-arm`) have one: each installs the box that
`src/core/project/backends/boxRelease.json` pins. `create` also installs the agent's dependencies
and the CDK app's, which `dev` and `deploy` use, so the tests don't pass `--skip-install`.

The tests that deploy also need `AGENTCORE_E2E_BOX_CDK`: the pinned `@aws/agentcore-cdk` release
cannot deploy a Box project yet. Set it to an `@aws/agentcore-cdk` version or a `file:` tarball
that can, for example one packed from the `box-integration` branch of
[agentcore-l3-cdk-constructs](https://github.com/aws/agentcore-l3-cdk-constructs) with
`npm run build && npm pack --ignore-scripts`. The tests install it in the `agentcore/cdk` of each
Box project that deploys. Without it, they skip. In CI, the macOS and Linux arm64 runners set it to
a tarball they build from agentcore-l3-cdk-constructs at the workflow's `l3Ref` input (default
`box-integration`), checked out with a read-only token from the repository's GitHub App. Remove
those steps once a released `@aws/agentcore-cdk` deploys Box projects and the pin is bumped. CI
also skips `agent_python_langchain_box` in the deploy tests: its AgentCore Runtime logs hold
OpenTelemetry's `Failed to detach context` at ERROR level, which the log check refuses.

The `dev` tests also need a machine where `box run` can start its sandbox, and for the container
template a container tool. The container template's `dev` test skips when no `docker`, `podman`
or `finch` runs from PATH; in CI, the Linux arm64 runner runs it. A tool that
is installed but stopped, such as Docker Desktop, still counts, so that test then fails. Box
listens on the protocol's fixed port (8080, 8000 or 9000), so the `dev` tests run one at a time
and need those ports free:

```sh
AGENTCORE_E2E_BOX_CDK=file:/path/to/aws-agentcore-cdk-1.1.0.tgz bun run test:e2e -- --tagsFilter='box'
```

That runs each Box template on its default Python. The CodeZip box template on Python 3.10 to 3.13
(`py_strands_box_3_10` to `py_strands_box_3_13`) is in the runtime templates describe, so it runs
with `--tagsFilter='runtime'` or a full run, given `box` and the same opt-in.

The `box-egress` tests check that box lets the agent reach the host its profile allows
(`checkip.amazonaws.com`) and blocks any other (`example.com`): one under `agentcore dev`, and one
on AgentCore Runtime, where the allowed host's calls go through the runtime's Box gateway. The
second deploys, so it also needs `AGENTCORE_E2E_BOX_CDK`. They reach public hosts, so the network
can make them fail: the dev test retries twice, and the deployed one retries only its invoke.
`--tagsFilter='box'` leaves them out. A full run includes them; in CI they run on the macOS and Linux
arm64 runners:

```sh
bun run test:e2e -- --tagsFilter='box-egress'
```

The pre-built Runtime tests accept existing Linux ARM64 HTTP images. The test handler must return
`{"version":"v1","echo":<request>}` for the initial image and `"v2"` for the update:

```sh
export AGENTCORE_PREBUILT_V1_URI='<private ECR tag URI>'
export AGENTCORE_PREBUILT_V1_DIGEST_URI='<same image by digest>'
export AGENTCORE_PREBUILT_V2_URI='<updated private ECR image>'
# Optional: an existing public ECR image with the v1 handler.
export AGENTCORE_PREBUILT_PUBLIC_URI='<public ECR image URI>'
# Until the CDK release includes them, install a package packed from CDK PRs #463 and #440.
export AGENTCORE_CDK_PACKAGE=/absolute/path/to/aws-agentcore-cdk.tgz
bun run test:e2e e2eTest/project/prebuilt-runtime.test.ts
```

These tests skip when their image variables are absent. They add each Runtime with
`agentcore add runtime --build-config '{"containerUri":"..."}'`, then exercise build, deploy,
invoke, digest pinning, a named endpoint, an image update that keeps the Runtime ID, the absence
of build resources, and stack teardown. They never create or publish the image fixtures. Their
projects use the standard e2e prefix, so the setup sweep removes stacks left by an interrupted run.

## Harness feature parity (isolated live AWS)

This suite uses a dedicated configuration that **does not load the general stale-stack cleanup
hook**. It creates only uniquely named test stacks/harnesses, records a ledger and command results,
and deletes its own resources in teardown. It requires AWS CLI v2, live credentials with the
necessary deployment permissions, model access, and the built Node CLI. The declarative case
requires the newly packed L3 package, not a root-level link:

```sh
# In the L3 repository:
npm run build
npm pack --ignore-scripts --pack-destination /tmp

# In the CLI repository:
bun run build
export AWS_REGION=us-west-2
export AGENTCORE_HARNESS_PARITY=1
export AGENTCORE_HARNESS_ACCOUNT="$(aws sts get-caller-identity --query Account --output text)"
export AGENTCORE_CLI_PATH="node $PWD/dist/index.js"
export AGENTCORE_CDK_PACKAGE=/tmp/aws-agentcore-cdk-1.6.0.tgz
bunx vitest run --config vitest.harness-parity.config.ts
```

Use the exact tarball just built, not a stale tarball with the same package version. The suite
checks the generated application's lockfile integrity and resolved `aws-cdk-lib`, the synthesized
and deployed `Hooks`, in-place resource IDs, and actual hook delivery via test SQS consumers.
The project tests cover the old dependency pin syncing to the new vended pin. Resources include
Lambda, SNS, EventBridge, SQS, Cognito, IAM, Memory, and harnesses; they incur real AWS charges.
Do not run this against an account you are not authorized to use for these bounded resources.

The default inline-function continuation uses text content. Set
`AGENTCORE_HARNESS_JSON_CALLBACK=1` to reproduce the separately documented live service error
for JSON tool-result content. This is an expected investigation path, not a passing parity gate.
See [the capability and verification report](../docs/harness-feature-parity.md) for the concrete
service blocker and recorded results. Tests inspect the final response before submitting a result
and never execute model-requested tools locally.

Additional isolated Harness suites use the same built CLI, explicit account/Region, and exact L3
artifact. Obtain `CREDENTIAL_EXPIRATION` from the credential issuer; do not invent a future time.
Each suite uses its own uniquely named resources and ledger, not the general stale-stack sweep:

```sh
AGENTCORE_ADDITIONAL_PARITY=1 \
AGENTCORE_ADDITIONAL_CREDENTIAL_EXPIRATION="$CREDENTIAL_EXPIRATION" \
  bunx vitest run --config e2eTest/harness/additional-parity.config.ts

AGENTCORE_HARNESS_ENV_CAP=1 \
  bunx vitest run --config vitest.harness-env.config.ts

AGENTCORE_HARNESS_REMOVAL_CHECK=1 \
  bunx vitest run --config vitest.harness-parity.config.ts \
  --testNamePattern='declarative explicit hook removal'

AGENTCORE_PROVIDER_PARITY=1 \
AGENTCORE_PROVIDER_CREDENTIAL_EXPIRATION="$CREDENTIAL_EXPIRATION" \
  bunx vitest run --config e2eTest/harness/provider-parity.config.ts
```

The additional suite exercises real IAM-signed MCP calls, nonempty skills and namespace-map
memory. The environment test uses 3,000 characters (above the old 2,048 validator cap); setting
`AGENTCORE_HARNESS_ENV_LENGTH=5000` reproduces the service's 4,000-character **aggregate**
environment rejection despite its 5,000-character per-value schema. The hook-removal case first
verifies the CLI refuses omission of a previously nonempty list, then clears explicitly with `[]`
and checks service state and obsolete IAM grant removal.

The provider suite uses an owned OpenAI-compatible Lambda endpoint and throwaway Identity key,
not a real OpenAI credential. It deliberately fails on the current backing-service rejection of
`advertisedScopeMapping`; `AGENTCORE_PROVIDER_NO_ADVERTISED_SCOPE=1` selects a separately labeled
control, not a silent fallback. The optional negative ID-token probe also observed an untriaged
HTTP 500. See the verification report rather than treating every suite as green. Tests remove
owned resources and exact owned template-object versions, leaving shared bootstrap infrastructure
intact. Preserve the credential source until every suite's teardown finishes.

## Read-only payment acceptance

See [payment inputs](../docs/payments.md#dependency-and-acceptance-gates) for required sandbox
intent IDs and buyer identities. Run `bunx vitest run --config vitest.payment-e2e.config.ts`.
This dedicated configuration does not load the deployment suite's stale-stack cleanup hook.
The top-level e2e configuration excludes these payment tests because it does not provide their
required fixture inputs.
