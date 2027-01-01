# {{name}}

This folder is the code for the `{{name}}` runtime. The AgentCore CLI created it
with `agentcore add runtime` and a container build in `--build-config`, without
`--language`. This README explains what your image needs so that `agentcore dev`
and `agentcore deploy` work. Any language works: the CLI builds the `Dockerfile`
and AgentCore runs the image.

Using a coding agent? Point it at `AGENTS.md` in this folder. It has the same
requirements, written as instructions.

## What goes in this folder

```
app/{{name}}/
├── Dockerfile        # required: builds the image AgentCore runs
├── .dockerignore     # recommended: keeps build output and secrets out of the image
└── ...               # your code, in any language, and whatever the Dockerfile copies
```

The build context is this folder, unless `"buildContextPath"` in agentcore.json
names another folder, relative to the project root. The `Dockerfile` can `COPY`
anything in the build context.

## How `agentcore.json` describes this runtime

`agentcore add runtime` registered this runtime as a container build:

- **`"build": "Container"`** builds the image in AWS CodeBuild at deploy.
  **`"build": "ContainerLocal"`** builds it on this machine with Docker, Finch,
  or Podman. `dev` always builds it locally.
- **`"dockerfile"`** names the Dockerfile, relative to the build context. To use
  another file name or a subfolder, change it.
- There is no `"entrypoint"`: the image decides what runs (`CMD` /
  `ENTRYPOINT` in the Dockerfile).
- There is no `runtimeVersion`: the base image picks the language version.
- The project's memories and credentials are available to this runtime, and
  so are its gateways (except one bound to another runtime) and, when the
  runtime serves HTTP, its payment managers.

If `dev` or `deploy` finds no `Dockerfile` here, it stops and says so. It never
switches the runtime to a direct code deploy on its own.

## The runtime contract

AgentCore sends requests to a server your image runs. An AgentCore SDK
implements the contract for you, for example:

- Python: `bedrock-agentcore` (https://github.com/aws/bedrock-agentcore-sdk-python)
- TypeScript: `bedrock-agentcore` (https://github.com/aws/bedrock-agentcore-sdk-typescript)
- Java: Spring AI AgentCore (https://github.com/spring-ai-community/spring-ai-agentcore)

For complete agents, see the samples at
https://github.com/awslabs/amazon-bedrock-agentcore-samples.

{{#if (eq protocol "HTTP")}}
For HTTP, the server listens on port **8080**, takes each invocation's JSON
payload on `POST /invocations` (returning JSON or a `text/event-stream`
stream), and answers health checks on `GET /ping` with
`{"status": "Healthy"}` (or `"HealthyBusy"` to keep a busy session alive).

Full contract: https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-http-protocol-contract.html
{{/if}}
{{#if (eq protocol "MCP")}}
For MCP, the server listens on port **8000** and serves `POST /mcp` with the
streamable HTTP transport. Stateless mode is the default, and the server must
accept the platform-provided `Mcp-Session-Id` header. Stateful mode also works.
It is required for elicitation and sampling with MCP protocol version
2025-11-25 and earlier; from 2026-07-28 those use multi-round-trip requests,
which work in stateless mode.

Full contract: https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-mcp-protocol-contract.html
{{/if}}
{{#if (eq protocol "A2A")}}
For A2A, the server listens on port **9000**, takes JSON-RPC 2.0 messages
(such as `message/send`) on `POST /`, publishes its agent card at
`GET /.well-known/agent-card.json`, and answers `GET /ping`.

Full contract: https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-a2a-protocol-contract.html
{{/if}}
{{#if (eq protocol "AGUI")}}
For AG-UI, the server listens on port **8080**, takes an AG-UI
`RunAgentInput` on `POST /invocations` and streams AG-UI events back as
server-sent events, and answers health checks on `GET /ping`.

Full contract: https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-agui-protocol-contract.html
{{/if}}

Every protocol also shares these:

- AgentCore runs your image on **{{archLabel}}** Linux and expects the server to
  listen on `0.0.0.0`.
- Each request carries an `X-Amzn-Bedrock-AgentCore-Runtime-Session-Id`
  header. Requests with the same session ID go to the same session (the same
  microVM), so you can keep per-conversation state in memory.
- Custom request headers only reach your code if they are named
  `X-Amzn-Bedrock-AgentCore-Runtime-Custom-*` and listed in
  `--request-header-allowlist` (`requestHeaderAllowlist` in `agentcore.json`).
- If you write your own `/ping`, don't set the optional `time_of_last_update`
  to the current time on every ping. Change it only when the status changes,
  or idle sessions never time out and can use up your session quota.

### Platform version V2

`--platform-version V2` (`platformVersion` in `agentcore.json`) prepares your
agent once and starts each session from a snapshot of it, so cold starts stay
fast as images and traffic grow. V2 is offered in
[some Regions](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-how-it-works.html#runtime-platform-versions).
If you don't set it, the service picks the version for your account, so set
it when you need a specific one.
On V2:

- Without a warmup hook, the snapshot is taken when your health check
  (`GET /ping`) first passes, so report healthy only after your agent has
  loaded what sessions need. If the health check doesn't pass in time, the
  create or update fails.
- Build reusable clients before the snapshot, and refresh credentials when
  they expire.
- Create random values, IDs, tokens and timestamps in the request handler,
  from the operating system's random source. A random generator seeded
  before the snapshot repeats the same sequence in every session.
- Use a snapshot-safe OpenSSL. On Amazon Linux 2023:
  `RUN dnf swap -y openssl-libs openssl-snapsafe-libs`. OpenSSL builds that
  libraries bundle can repeat values.
- Every session reports the same hostname and PID, so don't use either as an
  ID.
- `--hooks-configuration` adds a build warmup hook, for example
  `{"build":{"warmup":{"action":{"httpPost":{"path":"/warmup"}}}}}` (keys are
  camelCase). After the health check passes, the service sends `POST /warmup`
  to your agent twice, with the `X-Amzn-Bedrock-AgentCore-Runtime-Warmup-Type`
  header set to `memory` (before the snapshot: load and keep what sessions
  need) and then `disk` (after it: read the files a session starts with).
  Return 2xx only when the work is done. The two calls share 120 seconds, and
  a failed call fails the create or update. Serve the route on the serving
  port ({{port}}). Leave `port` unset unless a separate server in your agent
  listens on another port. `agentcore dev` runs the same calls, and can't
  reach a hook that listens only on `127.0.0.1` inside the container.
- `--resource-configurations` sets a committed memory baseline per session.
  Each update replaces both settings, so keep them set in `agentcore.json`.
- Creating or updating a V2 runtime takes several minutes. Keep
  `platformVersion` set: removing it doesn't move the runtime back, and a
  later replacement of the runtime would start on the service's default for
  your account. Set `V1` to move back.
- If deploy fails with "platformVersion V2 is not available for this
  account", the target's Region, or your account, doesn't offer V2: deploy to
  a supported Region or set `V1`.

More: https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-v2-optimize.html

## The image

- **{{archLabel}}.** AgentCore runs {{archLabel}} Linux, so your base image has to
  support `{{dockerPlatform}}`. Most official images do.
- **Port.** Listen on `0.0.0.0` on port {{port}} and `EXPOSE` it. `agentcore dev`
  sets `PORT`{{#if (eq protocol "MCP")}} (and `FASTMCP_PORT`){{/if}} to the same port. Reading it is optional.
- **Non-root user.** Recommended: run as a non-root user (for example
  uid 1000).
- **Build inside the image.** The build runs only `docker build`, so compile
  and install dependencies in the Dockerfile (a multi-stage build keeps the
  final image small). Nothing from your machine is used except the build context.
- **Observability.** To get traces and logs in CloudWatch, start your server
  with your language's OpenTelemetry agent (for example
  `opentelemetry-instrument` for Python).

Notes:

- **Build context.** Add a `.dockerignore` to keep build output and local
  files out of the image. Docker reads `<Dockerfile name>.dockerignore`
  instead when it exists, so put your rules in that file then. `deploy` leaves
  `.env` files out unless a `!` line in your ignore file adds them back, but
  `agentcore dev` doesn't, so list them there.
- **Build arguments.** To pass build arguments, set `customDockerBuildArgs` on
  this runtime in `agentcore.json`. Build arguments are not secret: they appear
  in logs and image metadata.
- **Local engine.** `agentcore dev` builds and runs the image locally with
  Docker, Podman or Finch, so you need one of them installed.

## Using other resources

Resources you add to the project are passed to your runtime as environment
variables named after the resource:

- Memory (`agentcore add memory`): `MEMORY_<NAME>_ID` and `MEMORY_<NAME>_ARN`,
  where `<NAME>` is the memory name in upper case.
- Gateway (`agentcore add gateway`): `AGENTCORE_GATEWAY_<NAME>_URL`,
  `AGENTCORE_GATEWAY_<NAME>_ARN` and `AGENTCORE_GATEWAY_<NAME>_AUTH_TYPE`, where
  `<NAME>` is the gateway name in upper case with every character other than
  letters and digits turned into `_`.
- Credential (`agentcore add credentials`): `CREDENTIAL_<NAME>_NAME`, the
  provider name (not the secret), where `<NAME>` is the credential name in
  upper case with `.` and `-` turned into `_`.

An MCP Gateway's URL is already its complete MCP endpoint. A Gateway with
`protocolType: "None"` provides a bare origin instead: append `/mcp` when
using its MCP interface, or append the route required by the HTTP target.

For example, a memory named `{{memoryExample.name}}` shows up as
`{{memoryExample.env}}`, a gateway named `{{gatewayExample.name}}` as
`{{gatewayExample.env}}`, and a credential named `{{credentialExample.name}}` as
`{{credentialExample.env}}`. Read them at startup and handle them being
missing, so your code still runs before the resource exists.

**API keys** (for example for a non-Bedrock model provider): add them with
`agentcore add credentials`. The secret is never put in an environment
variable. Fetch it at runtime through AgentCore Identity, using the provider
name from `CREDENTIAL_<NAME>_NAME`.

Your own variables go in `--environment-variables` (deployed, and also set by
`dev`) or `agentcore/.env.local` (local only, gitignored).

## Run it locally

```bash
agentcore dev
```

`dev` builds the image, runs it, and sets a few variables for you:

- `PORT`: the port to listen on inside the container ({{port}}).
- `LOCAL_DEV=1`: use this if your code should behave differently locally,
  for example reading an API key from `.env.local` instead of AgentCore
  Identity.
- `AWS_REGION`, and your AWS credentials (from the environment, or `~/.aws`
  mounted read-only at `/aws-config`).

`dev` sets no resource variables (`MEMORY_...`, `AGENTCORE_GATEWAY_...`). To
use a deployed resource locally, put its variable in `agentcore/.env.local`.

## Deploy and invoke

```bash
agentcore deploy
{{#if (eq protocol "HTTP")}}
agentcore invoke --runtime {{name}} --payload '{"prompt": "Hello"}'
{{else}}
agentcore invoke --runtime {{name}}
{{/if}}
```

`deploy` builds the image (in AWS CodeBuild for a Container build, locally for
ContainerLocal), pushes it to Amazon ECR, and points the runtime at it.
