# Per-target configuration overrides

One project can deploy to several targets in `agentcore/aws-targets.json`: a dev account and a
prod account, say. Most settings are the same everywhere, but some are not: the VPC a runtime runs
in, an environment variable that names the stage, a cost-allocation tag. `targetOverrides` in
`agentcore.json` holds the values that one target uses in place of the base spec.

```json
{
  "name": "orders",
  "version": 2,
  "tags": { "team": "orders" },
  "runtimes": [
    {
      "name": "agent",
      "build": "CodeZip",
      "entrypoint": "main.py",
      "codeLocation": "app/agent",
      "runtimeVersion": "PYTHON_3_13",
      "networkMode": "PUBLIC",
      "envVars": [{ "name": "STAGE", "value": "dev" }]
    }
  ],
  "targetOverrides": {
    "prod": {
      "tags": { "env": "prod" },
      "runtimes": {
        "agent": {
          "networkMode": "VPC",
          "networkConfig": {
            "subnets": ["subnet-0123456789abcdef0"],
            "securityGroups": ["sg-0123456789abcdef0"]
          },
          "envVars": [{ "name": "STAGE", "value": "prod" }]
        }
      }
    }
  }
}
```

`agentcore deploy --target prod` deploys `agent` in the VPC with `STAGE=prod`, and tags the
project's resources `team=orders` and `env=prod`. `agentcore deploy --target dev` deploys the base
spec. Deploy merges a target's overrides in memory, for that target only, and never writes them
into the base config. Deploy can still rewrite `agentcore.json` for other reasons (a runtime's
build settings re-derived from its code, a Box project's gateway targets); those writes change
only the base config, and leave `targetOverrides` as it was.

## What can be overridden

Each target's block takes these keys, and no others:

| Key                             | Merge rule                                                                         |
| ------------------------------- | ---------------------------------------------------------------------------------- |
| `tags`                          | Project tags. Merged by key: an override value wins, other base keys stay.         |
| `runtimes.<name>.networkMode`   | Replaces the base value.                                                           |
| `runtimes.<name>.networkConfig` | Merged field by field. `subnets` and `securityGroups` replace the base list whole. |
| `runtimes.<name>.envVars`       | Merged by `name`: an override value wins in the base's place, new names go last.   |
| `runtimes.<name>.tags`          | Runtime tags. Merged by key.                                                       |

A runtime is named by its `name` in `runtimes`. An unknown key anywhere in an override is an error, and so is an
environment variable named twice in one override. An empty value (`{}`, `[]`) changes nothing and
adds no field the base lacks, and an empty block does nothing.

An override cannot remove a field. A base runtime with `networkMode: "VPC"` and a `networkConfig`
cannot be overridden to `PUBLIC`, because `networkConfig` is only allowed in VPC mode. Put the
PUBLIC settings in the base spec and override the targets that run in a VPC.

## Validation

Deploy checks the spec each target deploys, its overrides merged in, against the same rules as
the base spec, and names the target in the error:

```
Target "prod": agentcore.json with targetOverrides.prod merged in is invalid. Fix targetOverrides.prod or the base config it overrides:
  - runtime "agent".networkConfig: networkConfig is required when networkMode is VPC
```

So a rule such as "VPC mode needs `networkConfig`", or "a Container build in VPC mode needs
`networkConfig.vpcId`", holds for each target. The base spec is valid without any target: a key
of `targetOverrides` does not have to name a target in `aws-targets.json`.

Deploy warns, and still deploys, when:

- `targetOverrides` names a target that `aws-targets.json` does not define.
- `targetOverrides` names a target that is no longer in `aws-targets.json` but still has a deployed
  stack.
- The target was last deployed with runtime overrides and now has none, so its runtimes go back to
  the base configuration.

`agentcore/.cli/deployed-state.json` records, for each target, which runtimes its last deploy
overrode. It records the names only, never the values.

## Commands

`agentcore add target-override` writes into `targetOverrides.<target>`, merging with the overrides
already there by the rules above. It takes the flags of `agentcore add runtime`, with the same
JSON shapes:

```sh
# Run the agent in a VPC in prod.
agentcore add target-override --target prod --runtime agent --network-mode VPC \
  --network-config '{"subnets":["subnet-0123456789abcdef0"],"securityGroups":["sg-0123456789abcdef0"]}'

# Set an environment variable for prod.
agentcore add target-override --target prod --runtime agent \
  --environment-variables '{"STAGE":"prod"}'

# Tag every resource of the project in prod. Without --runtime, --tags sets the project tags.
agentcore add target-override --target prod --tags env=prod
```

It refuses an override of a runtime the project does not have, and one that leaves the target's
spec invalid, and then writes nothing. `--json` prints the target's block as written.

`agentcore remove target-override` removes a target's block, one runtime's override, or one field,
and then any object that leaves empty:

```sh
agentcore remove target-override --target prod                                # the whole block
agentcore remove target-override --target prod --runtime agent                # one runtime
agentcore remove target-override --target prod --runtime agent --field envVars
agentcore remove target-override --target prod --field tags                   # the project tags
```

`agentcore remove runtime` removes the runtime's overrides from every target, and
`agentcore remove all` removes every runtime override and keeps the project tags overrides. Both
print a line for each runtime override they remove, and list them in `--json` as
`removedTargetOverrides`, by target and runtime name.

`add target-override` refuses an empty value (`--environment-variables '{}'`), which would override
nothing.

## Requirements

Target overrides need an `@aws/agentcore-cdk` that exports `applyTargetOverrides`. Build and
deploy check for it, and stop with the version to install when the project's CDK package is older.

Deploy sets `AGENTCORE_SYNTH_TARGET` for synth, so that a target that has never been deployed
does not stop the deploy of another. The CDK app honors it, synthesizing only the deployed target's
stack, from the `@aws/agentcore-cdk` release that exports `applyTargetOverrides` (1.8.0); with an older
pin in `agentcore/cdk/package.json`, synth ignores it and still builds every target.
`agentcore build` and `agentcore migrate` always synthesize every target, and ignore a value of
`AGENTCORE_SYNTH_TARGET` set in your shell.

## Adding an overridable field

For contributors. A field joins the allowlist only when all of these hold:

- It differs per account or per stage in practice: a network id, a stage name, a cost tag.
- CloudFormation updates it in place. A field whose change replaces the resource would replace a
  target's resource each time someone edits an override.
- It is not identity or build mode: not a name, the `build` type, the code location, or the
  execution role.
- It is not a secret. Overrides are in `agentcore.json`, which is committed.
- Someone has asked for it.

Then:

1. Add it to `RuntimeOverrideSchema` or `TargetOverrideSchema` in
   `src/projectSchemas/target-overrides.ts`, and its merge rule to `applyTargetOverrides` in
   `src/core/project/targetOverrides.ts`.
2. Make the same change in `@aws/agentcore-cdk`, whose `applyTargetOverrides` synth runs, and add a
   case to the shared fixtures, which both repositories keep identical under
   `src/core/project/__fixtures__/target-overrides/` here.
3. Add a flag to `agentcore add target-override` with the name and JSON shape `agentcore add runtime`
   uses, add the field to `OVERRIDABLE_RUNTIME_FIELDS` for `remove target-override --field`, and add
   its telemetry flag in `src/telemetry/shapes.tsx`.
4. Document it in the table above.
