# AWS Agent Registry

Use `agentcore registry` to see the available commands. You can work outside an AgentCore project.
The commands return JSON and use your configured AWS credentials and Region. Keep the same Region
throughout the workflow. See [AWS Agent Registry prerequisites and approval workflow](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/registry-get-started.html).

## Create a registry

```sh
agentcore registry create --name TeamTools --region us-east-1
```

Copy the returned `registryArn` into `REGISTRY` and wait for the registry to reach `READY`
in the AWS console. The remaining examples use the same Region.

```sh
export AWS_REGION=us-east-1
REGISTRY='<registryArn>'
```

## Add a record

Save this example as `forecast.json`. The outer object selects the descriptor format.
The MCP server's `data` field contains a JSON string.

```json
{
  "mcpServer": {
    "data": "{\"name\":\"example/forecast\",\"description\":\"City weather forecasts\",\"version\":\"1.0.0\"}",
    "dataSchemaVersion": "2025-12-11"
  }
}
```

```sh
agentcore registry add --registry-id "$REGISTRY" --name forecast \
  --record-type MCP --description "City weather forecasts" \
  --descriptors file://forecast.json
```

You can also pass inline JSON or use `--descriptors -` to read from stdin. Other examples of
record types and descriptor keys include `AGENT` with `a2aAgentCard`, `SKILL` with
`agentSkillsDefinition`, and `CUSTOM` with `custom`. AWS validates the contents for each type.

## Submit and approve

Use the `recordArn` returned by `add`. Both identifier flags accept an ID or ARN.
Check the record status with `list`. Once the record is in `DRAFT`, submit it for review.

```sh
RECORD='<recordArn>'
agentcore registry list --registry-id "$REGISTRY"
agentcore registry submit --registry-id "$REGISTRY" --record-id "$RECORD"
```

For a record in `PENDING_APPROVAL`, an authorized reviewer runs the following command after review.
Skip this step if the registry already approved the record automatically.

```sh
agentcore registry approve --registry-id "$REGISTRY" --record-id "$RECORD" \
  --reason "Verified the server description and owner"
```

## Find records

Use `list` to inspect records and their review status. Use `search` to find discoverable records
that match a query.

```sh
agentcore registry search --registry-id "$REGISTRY" --query "weather" --max-results 5
```

Both commands return one page. If the response includes `nextToken`, repeat the command
with the same arguments and append `--next-token '<nextToken>'`.
