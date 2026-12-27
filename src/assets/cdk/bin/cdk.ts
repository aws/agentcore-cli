#!/usr/bin/env node
import { App, DefaultStackSynthesizer } from 'aws-cdk-lib';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AwsDeploymentTargetSchema, readAgentCoreProject, resolveTargetStacks, transformAgentCoreJson } from '@aws/agentcore-cdk';
import { AgentCoreStack } from '../lib/cdk-stack';

try {
  // The AgentCore CLI runs this app from agentcore/cdk/; readAgentCoreProject walks up to agentcore/.
  const project = readAgentCoreProject();
  const app = new App();
  // Older @aws/agentcore-cdk releases strip these two fields when reading aws-targets.json.
  // Keep previously generated projects and direct CDK synths working with those library pins.
  type CdkTarget = (typeof project.targets)[number] & { stackName?: string; bootstrapQualifier?: string };
  const targets: CdkTarget[] = project.targets.length > 0 && !('bootstrapQualifier' in AwsDeploymentTargetSchema.shape)
    ? JSON.parse(readFileSync(join(project.configRoot, 'aws-targets.json'), 'utf8'))
    : project.targets;
  const physicalStacks = new Set<string>();
  // Box: every file asset of the stack (the agent code, the container build source, and the template)
  // goes under strands-box/, so the code location of each runtime in a Box project shows that it
  // belongs to the Box project. It is per stack, so it also covers a runtime with no `box`.
  const boxProject = isBoxProject(project.agentCoreJson);
  for (const stack of resolveTargetStacks({
    projectName: project.projectName,
    targets,
    deployedState: project.deployedState,
  })) {
    const target: CdkTarget | undefined = stack.target;
    // A CDK library that predates bootstrapQualifier read these settings without validating them.
    const qualifier = target?.bootstrapQualifier;
    if (qualifier !== undefined && (typeof qualifier !== 'string' || !/^[a-z0-9-]{1,10}$/.test(qualifier))) {
      throw new Error(`Invalid bootstrapQualifier for target '${target?.name}'. Use 1 to 10 lowercase letters, digits, or hyphens.`);
    }
    const physicalName = target?.stackName ?? stack.stackName;
    const location = JSON.stringify([stack.env?.account, stack.env?.region, physicalName]);
    if (physicalStacks.has(location)) {
      throw new Error(`Multiple targets resolve to CloudFormation stack '${physicalName}' in ${stack.env?.account}/${stack.env?.region}.`);
    }
    physicalStacks.add(location);
    // Keep the construct ID stable even when two environments use the same physical stack name.
    new AgentCoreStack(app, stack.stackName, {
      stackName: target?.stackName,
      env: stack.env,
      tags: stack.tags,
      description: stack.description,
      synthesizer: boxProject || qualifier
        ? new DefaultStackSynthesizer({
            qualifier,
            bucketPrefix: boxProject ? 'strands-box/' : undefined,
          })
        : undefined,
      application: transformAgentCoreJson(project.agentCoreJson, {
        projectRoot: project.projectRoot,
        credentials: stack.credentials,
        target: stack.target,
      }),
    });
  }
  app.synth();
} catch (error) {
  console.error('AgentCore CDK synthesis failed:', error instanceof Error ? error.message : error);
  process.exit(1);
}

/** Whether agentcore.json has `"projectType": "box"`. readAgentCoreProject returns it as `unknown`. */
function isBoxProject(agentCoreJson: unknown): boolean {
  return (
    typeof agentCoreJson === 'object' &&
    agentCoreJson !== null &&
    'projectType' in agentCoreJson &&
    agentCoreJson.projectType === 'box'
  );
}
