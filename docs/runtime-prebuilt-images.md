# Deploy an existing Runtime image

Set `containerUri` in `--build-config` on `agentcore add runtime` to deploy an image you have
already built and pushed to ECR:

```sh
agentcore add runtime --name agent \
  --build-config '{"containerUri":"123456789012.dkr.ecr.us-west-2.amazonaws.com/agent:v1"}'
agentcore deploy
agentcore invoke --runtime agent --payload '{"prompt":"Hello"}'
```

Private ECR tags and digests, and public ECR image URIs, are supported. The image must satisfy the
AgentCore Runtime contract, including Linux ARM64 and the selected protocol's server requirements.
The toolkit does not build, copy, publish, or check the existence of this image.

`--build-config` keys match `agentcore.json`. With `containerUri`:

- `build` must be `"Container"`; when omitted, the CLI writes `"build": "Container"`. `CodeZip` and
  `ContainerLocal` are rejected.
- `dockerfile`, `buildContextPath`, and `customDockerBuildArgs` are rejected: the image is not built.
- `--language` is optional. Without it, the persisted Runtime has no `entrypoint`: the image decides
  what runs. `codeLocation` is a schema-required placeholder. The CLI creates no source folder, and
  build and deploy do not read `codeLocation` or any local Dockerfile or manifest.

All other `add runtime` flags (`--protocol`, `--network-mode`, `--environment-variables`, and so
on) work as usual.

`agentcore build` synthesizes the deployment and builds nothing locally. `agentcore deploy` uses the
configured URI directly and grants the Runtime execution role the applicable ECR pull permissions.
Neither command creates a managed ECR repository, CodeBuild project, source archive, or
image-build custom resource for this Runtime. `agentcore dev` cannot run a pre-built image: it skips
pre-built Runtimes and runs the project's other Runtimes, and `--agent <name>` for a pre-built
Runtime explains how to deploy and invoke it instead.

Change `containerUri` in `agentcore/agentcore.json` and deploy to update the image. Use a new tag or
digest to trigger an update; replacing the contents of an unchanged tag does not change the
CloudFormation template. Named endpoints continue to select Runtime versions.

A deployed Runtime keeps its artifact type. Switching a deployed Runtime between a pre-built
`containerUri` and an image the toolkit builds (`Container` or `ContainerLocal`) is allowed, because
both are container artifacts. One exception: a `containerUri` in the ECR repository the toolkit
created for the Runtime's `Container` build is rejected before deploy, because switching away from
`Container` deletes that repository and its images. Copy the image to an ECR repository you manage
first, then set `containerUri` to the copy. Switching a deployed Runtime between `CodeZip` and `containerUri`, in
either direction, is rejected before deploy: the service does not allow changing a Runtime's
artifact type. Add a Runtime with a new name instead.

`networkMode: "VPC"` configures the deployed workload. A pre-built image does not require
`networkConfig.vpcId` for CodeBuild and is not subject to CodeBuild's five-security-group check.
Runtime networking must still satisfy VPC and account limits, including the security-groups-per-ENI
quota. This setting does not restrict inbound invocation to private endpoints.
The deployed workload still needs the [documented VPC networking prerequisites](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/agentcore-vpc.html#agentcore-vpc-endpoints),
including ECR and S3 connectivity for container images.

Cross-account images: the Runtime's execution role pulls the image with `ecr:BatchGetImage`,
`ecr:GetDownloadUrlForLayer`, and `ecr:BatchCheckLayerAvailability` on the repository, and
`ecr:GetAuthorizationToken`. The deploy grants these to the role, but when the repository is in
another account, its repository policy must also allow the Runtime's execution role (or its
account) as a principal for `ecr:BatchGetImage`, `ecr:GetDownloadUrlForLayer`, and
`ecr:BatchCheckLayerAvailability`; otherwise the Runtime cannot pull the image.

This feature requires `@aws/agentcore-cdk` 1.3.0 or newer, and a Runtime without an `entrypoint`
(added without `--language`) requires 1.8.0 or newer. Older packages can
silently strip unknown schema properties, so before building or deploying, the CLI checks that the
project's package supports every feature the project uses (pre-built Runtime images,
`ContainerLocal`, a Runtime without an entrypoint) and fails with the missing feature named. A
package that is installed but fails to load is reported with its own load error instead.
