import {
  CloudFormationClient,
  DeleteStackCommand,
  DescribeStacksCommand,
  paginateListStacks,
} from "@aws-sdk/client-cloudformation";
import {
  DeleteRouteTableCommand,
  DeleteSecurityGroupCommand,
  DeleteSubnetCommand,
  DeleteVpcCommand,
  DeleteVpcEndpointsCommand,
  DescribeNetworkInterfacesCommand,
  DescribeRouteTablesCommand,
  DescribeSecurityGroupsCommand,
  DescribeSubnetsCommand,
  DescribeVpcEndpointsCommand,
  DescribeVpcsCommand,
  EC2Client,
} from "@aws-sdk/client-ec2";
import { E2E_PREFIX } from "./constants";
import { createLogger } from "./helpers/logger";

const region = process.env.AWS_REGION ?? "us-east-1";
const stackPrefix = `AgentCore-${E2E_PREFIX}`;
const staleAgeMs = 2 * 60 * 60 * 1000;
const logger = createLogger("e2e-cleanup");

/**
 * The tag that @aws/agentcore-cdk puts on every resource of the private VPC of a `PRIVATE_VPC`
 * runtime, with the value `<stack>/<runtimes>` (secure-vpc.ts in agentcore-l3-cdk-constructs).
 */
const SECURE_VPC_TAG = "agentcore:secure-vpc";

/** Given a CloudFormation client, deletes stale e2e stacks while preserving active stacks. */
export async function cleanupStaleStacks(cfn: CloudFormationClient): Promise<void> {
  for await (const page of paginateListStacks({ client: cfn }, {})) {
    for (const stack of page.StackSummaries ?? []) {
      const status = stack.StackStatus ?? "";
      const age = Date.now() - (stack.CreationTime?.getTime() ?? Date.now());

      if (
        stack.ParentId ||
        !stack.StackName?.startsWith(stackPrefix) ||
        status === "DELETE_COMPLETE" ||
        status.endsWith("_IN_PROGRESS") ||
        age < staleAgeMs
      ) {
        continue;
      }

      try {
        logger.info(`deleting stale stack '${stack.StackName}' (${status})`);
        await cfn.send(new DeleteStackCommand({ StackName: stack.StackName }));
      } catch (error) {
        logger.warn(
          `failed to delete stale stack '${stack.StackName}': ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        // Leave failed cleanup for a later pre-run sweep.
      }
    }
  }
}

/**
 * Deletes the private VPCs that e2e stacks left behind. The stack of a `PRIVATE_VPC` runtime
 * retains its VPC, subnets, route table and security groups, because AgentCore keeps the runtime's
 * network interfaces for up to 8 hours after the runtime goes. A VPC is deleted only when its stack
 * is gone and no network interface remains in it; until then it is left for a later run. Its
 * subnets, security groups, endpoints and spare route table go first, since a VPC that holds any
 * of them cannot be deleted.
 */
export async function cleanupRetainedVpcs(
  ec2: EC2Client,
  cfn: CloudFormationClient,
): Promise<void> {
  const vpcs = await ec2.send(
    new DescribeVpcsCommand({ Filters: [{ Name: "tag-key", Values: [SECURE_VPC_TAG] }] }),
  );
  for (const vpc of vpcs.Vpcs ?? []) {
    const vpcId = vpc.VpcId;
    const owner = vpc.Tags?.find((tag) => tag.Key === SECURE_VPC_TAG)?.Value ?? "";
    const stackName = owner.split("/")[0] ?? "";
    if (!vpcId || !stackName.startsWith(stackPrefix)) continue;
    try {
      if (await stackExists(cfn, stackName)) continue;
      const inVpc = [{ Name: "vpc-id", Values: [vpcId] }];
      const interfaces = await ec2.send(new DescribeNetworkInterfacesCommand({ Filters: inVpc }));
      if ((interfaces.NetworkInterfaces ?? []).length > 0) {
        logger.info(`leaving retained VPC ${vpcId} of '${stackName}': it still has interfaces`);
        continue;
      }
      logger.info(`deleting retained VPC ${vpcId} of '${stackName}'`);
      const endpoints = await ec2.send(new DescribeVpcEndpointsCommand({ Filters: inVpc }));
      const endpointIds = (endpoints.VpcEndpoints ?? []).flatMap((e) =>
        e.VpcEndpointId ? [e.VpcEndpointId] : [],
      );
      if (endpointIds.length > 0) {
        await ec2.send(new DeleteVpcEndpointsCommand({ VpcEndpointIds: endpointIds }));
      }
      const subnets = await ec2.send(new DescribeSubnetsCommand({ Filters: inVpc }));
      for (const subnet of subnets.Subnets ?? []) {
        await ec2.send(new DeleteSubnetCommand({ SubnetId: subnet.SubnetId }));
      }
      const groups = await ec2.send(new DescribeSecurityGroupsCommand({ Filters: inVpc }));
      for (const group of groups.SecurityGroups ?? []) {
        if (group.GroupName === "default") continue;
        await ec2.send(new DeleteSecurityGroupCommand({ GroupId: group.GroupId }));
      }
      const tables = await ec2.send(new DescribeRouteTablesCommand({ Filters: inVpc }));
      for (const table of tables.RouteTables ?? []) {
        if (table.Associations?.some((association) => association.Main)) continue;
        await ec2.send(new DeleteRouteTableCommand({ RouteTableId: table.RouteTableId }));
      }
      await ec2.send(new DeleteVpcCommand({ VpcId: vpcId }));
      logger.info(`deleted retained VPC ${vpcId} of '${stackName}'`);
    } catch (error) {
      logger.warn(
        `failed to delete retained VPC ${vpcId} of '${stackName}': ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      // Leave it for a later pre-run sweep: a deleted endpoint can take minutes to go.
    }
  }
}

/** Whether stack `stackName` exists and is not deleted. */
async function stackExists(cfn: CloudFormationClient, stackName: string): Promise<boolean> {
  try {
    const found = await cfn.send(new DescribeStacksCommand({ StackName: stackName }));
    return (found.Stacks ?? []).some((stack) => stack.StackStatus !== "DELETE_COMPLETE");
  } catch (error) {
    if (error instanceof Error && /does not exist/.test(error.message)) return false;
    throw error;
  }
}

/**
 * Vitest's global setup: sweeps stale e2e stacks and the VPCs they retained once per run, before
 * any test file starts. As a `setupFiles` entry it ran in each test file's worker, so the sweeps ran
 * concurrently, were throttled (`Rate exceeded`), and tried each VPC several times. A failed sweep
 * never fails the run; a later run picks up what it left.
 */
export default async function setup(): Promise<void> {
  logger.info(`starting cleanup in ${region} for stacks prefixed with '${stackPrefix}'`);
  const cfn = new CloudFormationClient({ region, maxAttempts: 6 });
  try {
    await cleanupStaleStacks(cfn);
    logger.info(`cleanup finished`);
  } catch (error) {
    logger.error(`cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    await cleanupRetainedVpcs(new EC2Client({ region, maxAttempts: 6 }), cfn);
    logger.info(`VPC cleanup finished`);
  } catch (error) {
    logger.error(`VPC cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}
