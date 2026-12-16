export const networkConfigHelp = `(JSON: object)
The VPC the runtime runs in for this target. Merged field by field over the
runtime's networkConfig in agentcore.json: a field you leave out keeps its value
there, and subnets or securityGroups you pass replace that list whole. The
runtime then needs networkMode VPC, from agentcore.json or --network-mode.

JSON syntax:
  {
    "subnets": ["subnet-..."],         // 1 to 16 subnet ids
    "securityGroups": ["sg-..."],      // 1 to 16 security group ids
    "vpcId": "vpc-..."                 // required for a Container build in VPC mode
  }

See https://docs.aws.amazon.com/bedrock-agentcore-control/latest/APIReference/API_VpcConfig.html

Examples:
  --network-mode VPC --network-config '{"subnets":["subnet-0123456789abcdef0"],"securityGroups":["sg-0123456789abcdef0"],"vpcId":"vpc-0123456789abcdef0"}'

  --network-config '{"subnets":["subnet-0fedcba9876543210"]}'`;

export const environmentVariablesHelp = `(JSON: map of string to string)
Environment variables the runtime gets for this target. Merged by name into the
runtime's envVars in agentcore.json: a name you pass takes your value, and keeps
its place; a new name is added after the others. Do not put secrets here: the
values are written to agentcore.json.

Examples:
  --environment-variables '{"STAGE":"prod"}'

  --environment-variables '{"LOG_LEVEL":"debug","FEATURE_X":"on"}'`;
