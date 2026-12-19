# AgentCore CDK app

This CDK app is managed by the AgentCore CLI. It deploys everything declared in `agentcore/agentcore.json` into AWS
through the `@aws/agentcore-cdk` constructs. It is two files:

- `bin/cdk.ts` — the entry point. It reads the project once (`readAgentCoreProject`), creates one stack per deployment
  target (`resolveTargetStacks`), and turns `agentcore.json` into the application's props (`transformAgentCoreJson`).
  Everything about how `agentcore.json` is interpreted lives in the library, so it changes with the library version, not
  with this file.
- `lib/cdk-stack.ts` — `AgentCoreStack`, which instantiates one `AgentCoreApplication`. This is the file you edit.

Harness settings are read from `harness.yaml`. Inline `systemPrompt` text overrides
the conventional `system-prompt.md` file in the harness directory.

## The CLI runs it for you

You normally do not run this app directly:

```bash
agentcore build    # synthesizes the CloudFormation templates into agentcore/cdk/cdk.out
agentcore deploy   # synthesizes, then deploys the stack for the selected target
agentcore status   # reports the resources agentcore.json declares
```

`npm run build` compiles the app, and `npx cdk synth` / `npx cdk diff` work from this directory too.

## Configure a deployment target

An entry in `agentcore/aws-targets.json` can select the physical CloudFormation stack name and the CDK bootstrap qualifier.

```json
[
  {
    "name": "production",
    "account": "123456789012",
    "region": "us-east-1",
    "stackName": "corp-orders-production",
    "bootstrapQualifier": "corp"
  }
]
```

Each setting is optional. Use 1 to 10 lowercase letters, digits, or hyphens for `bootstrapQualifier`. CDK includes it in the asset bucket and repository names, the bootstrap version parameter, and IAM role names. `stackName` is the full physical name. For an existing deployment use its current name. A new target can have a different name. For a centrally managed bootstrap, use `agentcore deploy --skip-bootstrap`.

When a target uses a custom name or qualifier, build and deploy update an unmodified v1 `bin/cdk.ts` to read those fields. In a customized entry point, keep the construct ID and target tags, pass the target's `stackName` as the stack's physical name and its `bootstrapQualifier` to `DefaultStackSynthesizer`. Migration can use `stackName` when legacy state lacks a name. Its large-template upload still requires a bootstrap stack named `CDKToolkit`.

## Extending the stack

Add your own AWS resources in `lib/cdk-stack.ts` after the application and wire them to a runtime or harness through the
application's accessors. Runtimes and harnesses implement `iam.IGrantable`, so any AWS L2 grant accepts them, and they
expose `grantRead` / `grantWrite` / `grantReadWrite` for DynamoDB tables, S3 buckets and Secrets Manager secrets plus
`addEnvironmentVariable`:

```ts
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';

const orders = new dynamodb.Table(this, 'Orders', {
  partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
});
const checkout = this.application.runtime('checkout'); // or this.application.harness('support')
checkout.grantReadWrite(orders); // updates the runtime's execution role
checkout.addEnvironmentVariable('ORDERS_TABLE', orders.tableName);
orders.grantReadData(this.application.harness('support')); // any AWS L2 grant works too
```

Then run `agentcore deploy` again. An unknown name fails at synth and lists the names that exist.

If a runtime or harness is configured with an `executionRoleArn`, CDK cannot modify that imported role: every grant
emits a synth-time warning listing the permissions that were not attached, and the role must already carry them.

`agentcore status` reports only the resources `agentcore.json` declares; resources you add here are visible
through CloudFormation (`aws cloudformation describe-stack-resources`).

## Use an externally managed CDK bootstrap

If the target account is already bootstrapped by your organization, set `"skipBootstrap": true` on that target in `agentcore/aws-targets.json`. CLI deploy, TUI deploy, and harness dev then skip the bootstrap probe and creation step. CDK still checks the bootstrap version during deployment.

For a single run, pass `--skip-bootstrap` to `agentcore deploy` or `agentcore dev --agent <harness>`.
