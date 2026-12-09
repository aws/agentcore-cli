import { exists, runCLI } from '../../../../test-utils/index.js';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

describe('create command', () => {
  let testDir: string;

  beforeAll(async () => {
    testDir = join(tmpdir(), `agentcore-test-${randomUUID()}`);
    await mkdir(testDir, { recursive: true });
  });

  afterAll(async () => {
    await rm(testDir, { recursive: true, force: true });
  });

  describe('--no-agent', () => {
    it('creates project structure', async () => {
      const name = `Proj${Date.now()}`;
      const result = await runCLI(['create', '--name', name, '--no-agent', '--json'], testDir);

      expect(result.exitCode, `stderr: ${result.stderr}, stdout: ${result.stdout}`).toBe(0);

      const json = JSON.parse(result.stdout);
      expect(json.success).toBe(true);
      expect(await exists(json.projectPath), 'Project should exist').toBeTruthy();
      expect(await exists(join(json.projectPath, 'agentcore')), 'agentcore/ should exist').toBeTruthy();
    });

    it('rejects reserved names', async () => {
      const result = await runCLI(['create', '--name', 'Test', '--no-agent', '--json'], testDir);

      expect(result.exitCode).toBe(1);
      const json = JSON.parse(result.stdout);
      expect(json.success).toBe(false);
      expect(json.error.includes('conflicts')).toBeTruthy();
    });

    it('creates project-only scaffold with --project-name and no --name', async () => {
      const projectName = `ProjOnly${Date.now()}`;
      const result = await runCLI(['create', '--project-name', projectName, '--no-agent', '--json'], testDir);

      expect(result.exitCode, `stderr: ${result.stderr}, stdout: ${result.stdout}`).toBe(0);

      const json = JSON.parse(result.stdout);
      expect(json.success).toBe(true);
      expect(json.projectPath).toMatch(new RegExp(`/${projectName}$`));
      expect(await exists(join(json.projectPath, 'agentcore'))).toBeTruthy();
    });
  });

  describe('with agent', () => {
    it('creates project with agent', async () => {
      const name = `Agent${Date.now()}`;
      const result = await runCLI(
        [
          'create',
          '--name',
          name,
          '--language',
          'Python',
          '--framework',
          'Strands',
          '--model-provider',
          'Bedrock',
          '--memory',
          'none',
          '--json',
        ],
        testDir
      );

      expect(result.exitCode, `stdout: ${result.stdout}`).toBe(0);

      const json = JSON.parse(result.stdout);
      expect(json.success).toBe(true);
      expect(json.agentName).toBe(name);
      expect(await exists(join(json.projectPath, 'app', name))).toBeTruthy();
    });

    it('creates a harness project when no agent flags are given', async () => {
      // Without agent-path flags (--framework/--language/etc.) or --no-agent, create
      // defaults to the harness path rather than erroring on incomplete agent options.
      // Harness names are limited to 23 chars, so keep this short.
      const name = `H${Date.now().toString().slice(-6)}`;
      const result = await runCLI(['create', '--name', name, '--json'], testDir);

      expect(result.exitCode, `stdout: ${result.stdout}`).toBe(0);
      const json = JSON.parse(result.stdout);
      expect(json.success).toBe(true);
      expect(json.harnessName).toBe(name);
      expect(await exists(join(json.projectPath, 'app', name, 'harness.json'))).toBeTruthy();
    });

    it('validates framework', async () => {
      const result = await runCLI(
        [
          'create',
          '--name',
          'BadFW',
          '--language',
          'Python',
          '--framework',
          'NotReal',
          '--model-provider',
          'Bedrock',
          '--memory',
          'none',
          '--json',
        ],
        testDir
      );

      expect(result.exitCode).toBe(1);
      const json = JSON.parse(result.stdout);
      expect(json.success).toBe(false);
    });

    it('sets default namespaces for longAndShortTerm memory', async () => {
      const name = `MemNs${Date.now()}`;
      const result = await runCLI(
        [
          'create',
          '--name',
          name,
          '--language',
          'Python',
          '--framework',
          'Strands',
          '--model-provider',
          'Bedrock',
          '--memory',
          'longAndShortTerm',
          '--json',
        ],
        testDir
      );

      expect(result.exitCode, `stdout: ${result.stdout}`).toBe(0);

      const json = JSON.parse(result.stdout);
      expect(json.success).toBe(true);

      // Verify namespaces are set for each strategy
      const projectSpec = JSON.parse(await readFile(join(json.projectPath, 'agentcore/agentcore.json'), 'utf-8'));
      const memory = projectSpec.memories[0];

      const semantic = memory?.strategies?.find((s: { type: string }) => s.type === 'SEMANTIC');
      expect(semantic?.namespaceTemplates).toEqual(['/users/{actorId}/facts']);

      const userPref = memory?.strategies?.find((s: { type: string }) => s.type === 'USER_PREFERENCE');
      expect(userPref?.namespaceTemplates).toEqual(['/users/{actorId}/preferences']);

      const summarization = memory?.strategies?.find((s: { type: string }) => s.type === 'SUMMARIZATION');
      expect(summarization?.namespaceTemplates).toEqual(['/summaries/{actorId}/{sessionId}']);

      const episodic = memory?.strategies?.find((s: { type: string }) => s.type === 'EPISODIC');
      expect(episodic, 'EPISODIC strategy should exist in longAndShortTerm').toBeTruthy();
      expect(episodic?.namespaceTemplates).toEqual(['/episodes/{actorId}/{sessionId}']);
      expect(episodic?.reflectionNamespaceTemplates).toEqual(['/episodes/{actorId}']);
    });

    it('uses --project-name for project and --name for agent resource', async () => {
      const projectName = `AgentProj${Date.now().toString().slice(-6)}`;
      const agentName = `AgentResource${randomUUID().replace(/-/g, '').slice(0, 16)}`;
      const result = await runCLI(
        [
          'create',
          '--project-name',
          projectName,
          '--name',
          agentName,
          '--language',
          'Python',
          '--framework',
          'Strands',
          '--model-provider',
          'Bedrock',
          '--memory',
          'none',
          '--skip-git',
          '--skip-install',
          '--json',
        ],
        testDir
      );

      expect(result.exitCode, `stdout: ${result.stdout}, stderr: ${result.stderr}`).toBe(0);

      const json = JSON.parse(result.stdout);
      expect(json.success).toBe(true);
      expect(json.projectPath).toMatch(new RegExp(`/${projectName}$`));
      expect(json.agentName).toBe(agentName);
      expect(await exists(join(json.projectPath, 'app', agentName))).toBeTruthy();

      const projectSpec = JSON.parse(await readFile(join(json.projectPath, 'agentcore/agentcore.json'), 'utf-8'));
      expect(projectSpec.name).toBe(projectName);
      expect(projectSpec.runtimes[0].name).toBe(agentName);
    });

    it('uses --project-name for project and --name for agent resource', async () => {
      const projectName = `AgentProj${Date.now().toString().slice(-6)}`;
      const agentName = `AgentResource${randomUUID().replace(/-/g, '').slice(0, 16)}`;
      const result = await runCLI(
        [
          'create',
          '--project-name',
          projectName,
          '--name',
          agentName,
          '--language',
          'Python',
          '--framework',
          'Strands',
          '--model-provider',
          'Bedrock',
          '--memory',
          'none',
          '--skip-git',
          '--skip-install',
          '--json',
        ],
        testDir
      );

      expect(result.exitCode, `stdout: ${result.stdout}, stderr: ${result.stderr}`).toBe(0);

      const json = JSON.parse(result.stdout);
      expect(json.success).toBe(true);
      expect(json.projectPath).toMatch(new RegExp(`/${projectName}$`));
      expect(json.agentName).toBe(agentName);
      expect(await exists(join(json.projectPath, 'app', agentName))).toBeTruthy();

      const projectSpec = JSON.parse(await readFile(join(json.projectPath, 'agentcore/agentcore.json'), 'utf-8'));
      expect(projectSpec.name).toBe(projectName);
      expect(projectSpec.runtimes[0].name).toBe(agentName);
    });
  });

  describe('capacity provider', () => {
    it('attaches a template agent to an external capacity provider by ARN', async () => {
      const name = `CpArn${Date.now().toString().slice(-6)}`;
      const cpArn = 'arn:aws:bedrock-agentcore:us-west-2:123456789012:capacity-provider/some_pool-a1b2c3d4e5';
      const result = await runCLI(
        [
          'create',
          '--name',
          name,
          '--language',
          'Python',
          '--framework',
          'Strands',
          '--model-provider',
          'Bedrock',
          '--memory',
          'none',
          '--capacity-provider',
          cpArn,
          '--json',
        ],
        testDir
      );

      expect(result.exitCode, `stdout: ${result.stdout}, stderr: ${result.stderr}`).toBe(0);
      const json = JSON.parse(result.stdout);
      expect(json.success).toBe(true);

      const projectSpec = JSON.parse(await readFile(join(json.projectPath, 'agentcore/agentcore.json'), 'utf-8'));
      const runtime = projectSpec.runtimes[0];
      // ARN form persists as capacityProviderArn; a CP supplies its own network topology, so the
      // runtime carries no networkMode/networkConfig at all.
      expect(runtime.capacityProviderConfiguration).toEqual({ capacityProviderArn: cpArn });
      expect(runtime.networkMode).toBeUndefined();
      expect(runtime.networkConfig).toBeUndefined();
    });

    it('mounts capacity provider volumes attached to an ARN CP', async () => {
      const name = `CpVol${Date.now().toString().slice(-6)}`;
      const cpArn = 'arn:aws:bedrock-agentcore:us-west-2:123456789012:capacity-provider/some_pool-a1b2c3d4e5';
      const result = await runCLI(
        [
          'create',
          '--name',
          name,
          '--language',
          'Python',
          '--framework',
          'Strands',
          '--model-provider',
          'Bedrock',
          '--memory',
          'none',
          '--capacity-provider',
          cpArn,
          '--cp-volume-name',
          'weights',
          '--cp-volume-mount-path',
          '/mnt/weights',
          '--cp-volume-name',
          'cache',
          '--cp-volume-mount-path',
          '/mnt/cache',
          '--json',
        ],
        testDir
      );

      expect(result.exitCode, `stdout: ${result.stdout}, stderr: ${result.stderr}`).toBe(0);
      const projectSpec = JSON.parse(
        await readFile(join(JSON.parse(result.stdout).projectPath, 'agentcore/agentcore.json'), 'utf-8')
      );
      const fs = projectSpec.runtimes[0].filesystemConfigurations;
      expect(fs).toEqual([
        { capacityProviderVolume: { volumeName: 'weights', mountPath: '/mnt/weights' } },
        { capacityProviderVolume: { volumeName: 'cache', mountPath: '/mnt/cache' } },
      ]);
    });

    it('rejects cp-volume flags without --capacity-provider', async () => {
      const name = `CpBadVol${Date.now().toString().slice(-6)}`;
      const result = await runCLI(
        [
          'create',
          '--name',
          name,
          '--language',
          'Python',
          '--framework',
          'Strands',
          '--model-provider',
          'Bedrock',
          '--memory',
          'none',
          '--cp-volume-name',
          'x',
          '--cp-volume-mount-path',
          '/mnt/x',
          '--json',
        ],
        testDir
      );

      expect(result.exitCode).toBe(1);
      const json = JSON.parse(result.stdout);
      expect(json.success).toBe(false);
      expect(json.error).toContain('require attaching the runtime to a capacity provider');
    });

    it('rejects --network-mode when a capacity provider is attached', async () => {
      const name = `CpNm${Date.now().toString().slice(-6)}`;
      const result = await runCLI(
        [
          'create',
          '--name',
          name,
          '--language',
          'Python',
          '--framework',
          'Strands',
          '--model-provider',
          'Bedrock',
          '--memory',
          'none',
          '--capacity-provider',
          'arn:aws:bedrock-agentcore:us-west-2:123456789012:capacity-provider/some_pool-a1b2c3d4e5',
          '--network-mode',
          'PUBLIC',
          '--json',
        ],
        testDir
      );

      expect(result.exitCode).toBe(1);
      const json = JSON.parse(result.stdout);
      expect(json.success).toBe(false);
      expect(json.error).toContain('--network-mode cannot be set when attaching a capacity provider');
    });

    it('rejects mismatched --cp-volume-name / --cp-volume-mount-path pairs', async () => {
      const name = `CpBadPair${Date.now().toString().slice(-6)}`;
      const result = await runCLI(
        [
          'create',
          '--name',
          name,
          '--language',
          'Python',
          '--framework',
          'Strands',
          '--model-provider',
          'Bedrock',
          '--memory',
          'none',
          '--capacity-provider',
          'arn:aws:bedrock-agentcore:us-west-2:123456789012:capacity-provider/some_pool-a1b2c3d4e5',
          '--cp-volume-name',
          'a',
          '--cp-volume-name',
          'b',
          '--cp-volume-mount-path',
          '/mnt/a',
          '--json',
        ],
        testDir
      );

      expect(result.exitCode).toBe(1);
      const json = JSON.parse(result.stdout);
      expect(json.success).toBe(false);
      expect(json.error).toContain('matching pairs');
    });

    it('rejects the capacity-provider name form (a new project has no sibling to resolve)', async () => {
      const name = `CpName${Date.now().toString().slice(-6)}`;
      const result = await runCLI(
        [
          'create',
          '--name',
          name,
          '--language',
          'Python',
          '--framework',
          'Strands',
          '--model-provider',
          'Bedrock',
          '--memory',
          'none',
          '--capacity-provider',
          'my_pool',
          '--json',
        ],
        testDir
      );

      expect(result.exitCode).toBe(1);
      const json = JSON.parse(result.stdout);
      expect(json.success).toBe(false);
      expect(json.error).toContain('no capacity providers to reference by name');
    });
  });

  describe('non-interactive flag conflicts', () => {
    it('names the conflicting agent-path and harness-only flags', async () => {
      const result = await runCLI(
        ['create', '--name', 'Conflict1', '--framework', 'Strands', '--model-id', 'some-model', '--json'],
        testDir
      );

      expect(result.exitCode).toBe(1);
      const json = JSON.parse(result.stdout);
      expect(json.success).toBe(false);
      expect(json.error).toContain('--framework');
      expect(json.error).toContain('--model-id');
      expect(json.error).not.toContain('etc.');
    });
  });

  describe('--help', () => {
    it('shows examples and the mutually exclusive flag groups', async () => {
      const result = await runCLI(['create', '--help'], testDir);

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('Examples');
      expect(result.stdout).toContain('Agent-path flags');
      expect(result.stdout).toContain('Harness-only flags');
      expect(result.stdout).toContain('mutually exclusive');
    });
  });

  describe('--defaults', () => {
    // --defaults creates a harness project (the default), identical to passing no routing flags.
    // The harness path returns `harnessName` and writes app/<name>/harness.json.
    it('creates a harness project', async () => {
      const name = `Def${Date.now().toString().slice(-6)}`;
      const result = await runCLI(['create', '--name', name, '--defaults', '--json'], testDir);

      expect(result.exitCode, `stderr: ${result.stderr}`).toBe(0);
      const json = JSON.parse(result.stdout);
      expect(json.success).toBe(true);
      expect(json.harnessName).toBe(name);
      expect(await exists(join(json.projectPath, 'app', name, 'harness.json'))).toBeTruthy();
    });
  });

  describe('--dry-run', () => {
    it('shows files without creating', async () => {
      const name = `DryRun${Date.now()}`;
      const result = await runCLI(['create', '--name', name, '--defaults', '--dry-run'], testDir);

      expect(result.exitCode).toBe(0);
      expect(result.stdout.includes('would create') || result.stdout.includes('Dry run')).toBeTruthy();
      expect(await exists(join(testDir, name)), 'Should not create directory').toBe(false);
    });

    it('uses project-name for project paths and name for app paths', async () => {
      const projectName = `DryProj${Date.now().toString().slice(-6)}`;
      const agentName = `DryAgent${Date.now().toString().slice(-6)}`;
      const result = await runCLI(
        ['create', '--project-name', projectName, '--name', agentName, '--defaults', '--dry-run', '--json'],
        testDir
      );

      expect(result.exitCode).toBe(0);
      const json = JSON.parse(result.stdout);
      expect(json.projectPath).toMatch(new RegExp(`/${projectName}$`));
      expect(json.wouldCreate).toContain(`${json.projectPath}/app/${agentName}/`);
      expect(await exists(join(testDir, projectName)), 'Should not create directory').toBe(false);
    });
  });

  describe('--skip-git', () => {
    it('skips git initialization', async () => {
      const name = `NoGit${Date.now()}`;
      const result = await runCLI(['create', '--name', name, '--defaults', '--skip-git', '--json'], testDir);

      expect(result.exitCode, `stderr: ${result.stderr}`).toBe(0);
      const json = JSON.parse(result.stdout);
      expect(json.success).toBe(true);
      expect(await exists(join(testDir, name, '.git')), 'Should not have .git').toBe(false);
    });
  });

  describe('--output-dir', () => {
    it('creates in specified directory', async () => {
      const name = `OutDir${Date.now()}`;
      const customDir = join(testDir, 'custom-output');
      const result = await runCLI(
        ['create', '--name', name, '--defaults', '--output-dir', customDir, '--json'],
        testDir
      );

      expect(result.exitCode, `stderr: ${result.stderr}`).toBe(0);
      const json = JSON.parse(result.stdout);
      expect(json.success).toBe(true);
      expect(await exists(join(customDir, name)), 'Should create in custom dir').toBeTruthy();
    });
  });

  describe('existing folder', () => {
    it('rejects when folder already exists', async () => {
      const name = `Existing${Date.now()}`;
      // Create the folder first
      await mkdir(join(testDir, name), { recursive: true });

      const result = await runCLI(['create', '--name', name, '--no-agent', '--json'], testDir);

      expect(result.exitCode).toBe(1);
      const json = JSON.parse(result.stdout);
      expect(json.success).toBe(false);
      expect(json.error).toContain('already exists');
    });
  });

  describe('no flags', () => {
    it('launches TUI when no flags provided', async () => {
      const result = await runCLI(['create'], testDir);

      // CLI mode would show "--name is required" error in stderr
      // TUI mode does not - it launches the interactive wizard
      expect(result.stderr).not.toContain('--name is required');
    });
  });

  // Regression coverage for the create-harness VPC dispatch: the unit tests on
  // validateCreateHarnessOptions call the validator directly with a full options object, so they
  // could not catch command.tsx failing to forward container/subnets/securityGroups/vpcId into it.
  // These drive the real CLI dispatch (via runCLI --dry-run, no AWS) so the wiring is exercised.
  describe('harness VPC dispatch (--dry-run)', () => {
    const SUBNET = 'subnet-05169b775866f2440';
    const SG = 'sg-0390682a9d9f7dd8d';
    const VPC = 'vpc-07086549ccf106a5d';

    it('accepts a Container+VPC dockerfile harness when all VPC flags incl --vpc-id are supplied', async () => {
      const name = `HVpcOk${Date.now().toString().slice(-6)}`;
      const result = await runCLI(
        [
          'create',
          '--name',
          name,
          '--container',
          './Dockerfile',
          '--network-mode',
          'VPC',
          '--subnets',
          SUBNET,
          '--security-groups',
          SG,
          '--vpc-id',
          VPC,
          '--model-provider',
          'bedrock',
          '--dry-run',
        ],
        testDir
      );
      // Must NOT fail with the bogus "--subnets is required" (the regression); dry-run reaches synth-info.
      expect(result.exitCode, `stderr: ${result.stderr}, stdout: ${result.stdout}`).toBe(0);
      expect(result.stderr).not.toContain('--subnets is required');
    });

    it('rejects a Container+VPC harness missing --vpc-id with the friendly error', async () => {
      const name = `HVpcNoId${Date.now().toString().slice(-6)}`;
      const result = await runCLI(
        [
          'create',
          '--name',
          name,
          '--container',
          './Dockerfile',
          '--network-mode',
          'VPC',
          '--subnets',
          SUBNET,
          '--security-groups',
          SG,
          '--model-provider',
          'bedrock',
          '--dry-run',
        ],
        testDir
      );
      expect(result.exitCode).toBe(1);
      const out = `${result.stderr}${result.stdout}`;
      expect(out).toContain('--vpc-id is required');
      // It must NOT be the misleading "--subnets is required" message.
      expect(out).not.toContain('--subnets is required');
    });

    it('rejects a malformed --vpc-id on the harness path', async () => {
      const name = `HVpcBad${Date.now().toString().slice(-6)}`;
      const result = await runCLI(
        [
          'create',
          '--name',
          name,
          '--container',
          './Dockerfile',
          '--network-mode',
          'VPC',
          '--subnets',
          SUBNET,
          '--security-groups',
          SG,
          '--vpc-id',
          'vpc-XYZ',
          '--model-provider',
          'bedrock',
          '--dry-run',
        ],
        testDir
      );
      expect(result.exitCode).toBe(1);
      expect(`${result.stderr}${result.stdout}`).toContain('Invalid VPC ID format');
    });
  });
});
