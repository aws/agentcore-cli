# Instructions for coding agents: runtime `{{name}}`

You are writing the code for an AgentCore runtime that is deployed as a
container image. The AgentCore CLI builds the `Dockerfile` in this folder.
Follow these rules exactly, or `agentcore dev` and `agentcore deploy` will
fail. `README.md` in this folder explains each rule in more detail.

## Must

- Put a `Dockerfile` in the build context (this folder, unless
  `"buildContextPath"` in agentcore.json names another). Build everything inside
  the image (compile, install dependencies). `agentcore deploy` runs only
  `docker build`, in AWS CodeBuild or locally for a ContainerLocal build.
- Use a base image that supports `{{dockerPlatform}}`. AgentCore runs {{archLabel}} Linux.
{{#if (eq protocol "HTTP")}}
- Serve the AgentCore HTTP contract on `0.0.0.0` port 8080: `POST /invocations`
  (JSON in; JSON or `text/event-stream` out) and `GET /ping` (returns
  `{"status": "Healthy"}` or `{"status": "HealthyBusy"}`). Prefer an AgentCore
  SDK for your language, which implements both.
{{/if}}
{{#if (eq protocol "MCP")}}
- Serve MCP over streamable HTTP on `0.0.0.0` port 8000 at `POST /mcp`.
- Accept the platform-provided `Mcp-Session-Id` header. Stay stateless unless
  the user needs elicitation or sampling with MCP protocol version 2025-11-25
  or earlier, which requires stateful mode.
{{/if}}
{{#if (eq protocol "A2A")}}
- Serve A2A on `0.0.0.0` port 9000: JSON-RPC 2.0 at `POST /` (for example
  `message/send`), the agent card at `GET /.well-known/agent-card.json`, and
  `GET /ping`.
{{/if}}
{{#if (eq protocol "AGUI")}}
- Serve AG-UI on `0.0.0.0` port 8080: `POST /invocations` takes a
  `RunAgentInput` and streams AG-UI events as server-sent events, and
  `GET /ping` returns `{"status": "Healthy"}` or `{"status": "HealthyBusy"}`.
{{/if}}
- `EXPOSE {{port}}` in the Dockerfile. Run as a non-root user (for example uid 1000).
- Read resource IDs from environment variables (`MEMORY_<NAME>_ID`,
  `AGENTCORE_GATEWAY_<NAME>_URL`, `CREDENTIAL_<NAME>_NAME`, ...) and handle
  them being missing.
- Treat a Gateway URL according to its protocol: an MCP Gateway URL is already
  an MCP endpoint; a `protocolType: "None"` URL is a bare origin, so append
  `/mcp` for MCP or the route required by the HTTP target.
- Use the `X-Amzn-Bedrock-AgentCore-Runtime-Session-Id` header to tell
  conversations apart. Custom headers only arrive if they are named
  `X-Amzn-Bedrock-AgentCore-Runtime-Custom-*` and listed in
  `requestHeaderAllowlist`.
- If `platformVersion` is `V2` in `agentcore/agentcore.json`, load models and
  build reusable clients at startup, before the snapshot, and create random
  values, IDs and timestamps inside the request handler, from the operating
  system's random source. Use a snapshot-safe OpenSSL in the image. Refresh
  credentials when they expire.
- If `agentcore/agentcore.json` gives the runtime a
  `hooksConfiguration.build.warmup` hook, the agent must serve `POST <path>`
  from it on the hook's `port` if set, otherwise on the serving port: load what sessions need on the `memory` call,
  read startup files on the `disk` call, and return 2xx only when done. See
  the README's "Platform version V2" section.

## Must not

- Do not hardcode secrets or put `.env` files in this folder. Use
  `agentcore add credentials` and AgentCore Identity. `agentcore dev` does not
  leave `.env` files out of the image, so list them in the ignore file Docker
  reads: `<Dockerfile name>.dockerignore` if it exists, otherwise `.dockerignore`.
- Do not edit `agentcore/agentcore.json` unless the user asks. Do not add an
  `"entrypoint"` to this runtime: the image decides what runs.
- Do not delete the `Dockerfile`: this runtime is a container build, and `dev`
  and `deploy` stop without it.
{{#if (or (eq protocol "HTTP") (eq protocol "A2A") (eq protocol "AGUI"))}}
- If you implement `/ping` yourself, do not set `time_of_last_update` to the
  current time on every ping; only change it when the status changes.
{{/if}}

## Check your work

- Run `agentcore dev` and invoke the runtime locally.
- Run `agentcore deploy` when the user is ready.
- Contract reference: https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-{{contractPage}}-protocol-contract.html
