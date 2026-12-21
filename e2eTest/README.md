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
one, they skip. In CI, the macOS runner (Apple silicon), the Linux arm64 runner
(`ubuntu-24.04-arm`) and the Linux x86-64 runner (`ubuntu-latest`) have one: each installs the box
build of its machine that `src/core/project/backends/boxRelease.json` pins. The Windows runner has
none. `create` also installs the agent's dependencies
and the CDK app's, which `dev` and `deploy` use, so the tests don't pass `--skip-install`.

The tests that deploy use the `@aws/agentcore-cdk` release that `agentcore create` pins in
`src/assets/cdk/package.json`. CI skips `agent_python_langchain_box` in the deploy tests: its
AgentCore Runtime logs hold OpenTelemetry's `Failed to detach context` at ERROR level, which the
log check refuses.

The `dev` tests also need a machine where `box run` can start its sandbox, and for the container
template a container tool. The container template's `dev` test skips when no `docker`, `podman`
or `finch` runs from PATH; in CI, the Linux arm64 and Linux x86-64 runners run it. A tool that
is installed but stopped, such as Docker Desktop, still counts, so that test then fails. Box
listens on the protocol's fixed port (8080, 8000 or 9000), so the `dev` tests run one at a time
and need those ports free:

```sh
bun run test:e2e -- --tagsFilter='box'
```

That runs each Box template on its default Python. The CodeZip box template on Python 3.10 to 3.13
(`py_strands_box_3_10` to `py_strands_box_3_13`) is in the runtime templates describe, so it runs
with `--tagsFilter='runtime'` or a full run, given `box` on PATH.

The `box-egress` tests check that box lets the agent reach the host its profile allows
(`checkip.amazonaws.com`) and blocks any other (`example.com`): one under `agentcore dev`, and one
on AgentCore Runtime, where the allowed host's calls go through the runtime's Box gateway. They
reach public hosts, so the network can make them fail: the dev test retries twice, and the deployed
one retries only its invoke. `--tagsFilter='box'` leaves them out. A full run includes them; in CI
they run on the macOS, Linux arm64 and Linux x86-64 runners:

```sh
bun run test:e2e -- --tagsFilter='box-egress'
```

The `box` tests also deploy two projects with `agentcore create --containment private-vpc`, one of
`agent-python-strands-box` and one of `agent-python-strands-box-container`, whose runtimes run in
a private VPC with no internet path. Each stack retains its VPC when it goes, because AgentCore
keeps the runtime's network interfaces for up to 8 hours, so each run leaves two VPCs behind for
that long. In CI they run on the Linux x86-64 runner only, so a run holds two private VPCs, not two
for each runner with box; what they check happens on AgentCore Runtime, not on the runner. The e2e setup deletes each such VPC, by its `agentcore:secure-vpc` tag,
once its stack is gone and no network interface remains in it. That needs `ec2:Describe*`,
`ec2:DeleteVpc`, `ec2:DeleteSubnet`, `ec2:DeleteSecurityGroup`, `ec2:DeleteRouteTable` and
`ec2:DeleteVpcEndpoints`; without them the setup logs a warning and the VPCs stay. An account
allows 5 VPCs per region by default, and each run in the 8 hours takes two, so raise that quota
where the suite runs often. To run only those tests:

```sh
bun run test:e2e -- --tagsFilter='private-vpc'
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

## Read-only payment acceptance

See [payment inputs](../docs/payments.md#dependency-and-acceptance-gates) for required sandbox
intent IDs and buyer identities. Run `bunx vitest run --config vitest.payment-e2e.config.ts`.
This dedicated configuration does not load the deployment suite's stale-stack cleanup hook.
The top-level e2e configuration excludes these payment tests because it does not provide their
required fixture inputs.
