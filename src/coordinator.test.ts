import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { mockHost, mountWorker, test } from 'orca/testing';

import { parseProfile } from './config';
import { attemptDir, readJson, writeJson } from './files';
import { defaultPlan, validatePlan } from './plan';
import { registerWorkflow } from './worker';
import {
  emptyInputs,
  roles,
  roleIds,
  targets,
  type Check,
  type Inputs,
  type StageId,
  type Workflow,
} from './model';
import type { Draft, Material, Project } from './coordinator-intake';

const roster = [
  ...roleIds.map((role) => ({
    id: randomUUID(),
    name: roles[role],
    agent: 'codex',
    paused: false,
  })),
];
const endByNode: Partial<Record<StageId, [Check['kind'], Check['environment']][]>> = {
  design: [['design-baseline', 'design']],
  implement: [
    ['static', 'local'],
    ['mock', 'mock'],
  ],
  'ui-build': [['static', 'local']],
  scripts: [['static', 'local']],
  integrate: [['static', 'local']],
  visual: [['visual', 'test']],
  e2e: [
    ['e2e', 'mock'],
    ['e2e', 'test'],
    ['api-integration', 'test'],
  ],
  analytics: [
    ['analytics-browser', 'test'],
    ['analytics-ingestion', 'test'],
    ['analytics-secondary-ingestion', 'test'],
    ['analytics-parity', 'test'],
  ],
  regression: [['regression', 'test']],
};
const analyticsBot = roster[roleIds.indexOf('analytics-parity')];
const bindings = Object.fromEntries(roleIds.map((role, index) => [role, roster[index].id]));

async function setup(withCi = true) {
  const temporary = await realpath(await mkdtemp(join(tmpdir(), 'orca-coordination-')));
  const root = join(temporary, 'repo');
  const privateDir = join(temporary, 'private');
  await mkdir(privateDir);
  for (const target of ['desktop', 'mobile']) {
    await mkdir(join(root, 'src', target), { recursive: true });
    await writeFile(join(root, 'src', target, 'package.json'), '{}');
  }
  await writeFile(join(root, 'AGENTS.md'), '# Fixture workspace');
  const profile = parseProfile({
    mode: 'delivery',
    archive: 'delivery/requests',
    targets: [
      { id: 'desktop', label: 'Desktop', paths: ['src/desktop', 'e2e'] },
      { id: 'mobile', label: 'Mobile', paths: ['src/mobile', 'e2e'] },
    ],
  });
  await mkdir(join(root, '.orca'));
  await mkdir(join(root, 'e2e'));
  await writeJson(join(root, '.orca/frontend-workflow.json'), profile);
  await writeFile(join(root, '.gitignore'), 'test-results/\ndelivery/requests/\n');
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', root, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  git('init', '-q');
  git('config', 'user.email', 'workflow@example.test');
  git('config', 'user.name', 'Workflow fixture');
  git('add', '.');
  git('commit', '-qm', 'initial');

  const project: Project = {
    key: 'example',
    repoId: randomUUID(),
    baseBranch: 'refs/remotes/origin/main',
    scope: 'all',
    sources: ['https://work.example.test/'],
    testUrl: 'https://stage.example.test/',
    analyticsProject: 'fixture',
    analyticsSecondaryProject: 'second-fixture',
    ci: {
      command: '/bin/false',
      args: [],
      environment: 'test',
      versions: {
        desktop: 'https://stage.example.test/desktop-version',
        mobile: 'https://stage.example.test/mobile-version',
      },
    },
  };
  if (!withCi) delete project.ci;
  await writeJson(join(privateDir, 'projects.json'), { projects: [project] });
  const workspaceId = 'fixture-worktree';
  let branch = '';
  let creates = 0;
  let deploymentCalls = 0;
  let release = false;
  const host = mockHost({
    capabilities: [
      'workspace:read',
      'workspace:write',
      'terminal:send',
      'storage:own',
      'notifications:show',
    ],
    results: {
      'workspace.readContext': {
        workspaceId,
        displayName: 'Fixture',
        branch: 'feature/fixture',
        terminals: [],
      },
      'project.list': {
        projects: [
          { id: project.repoId, kind: 'git', name: 'Fixture', path: root, hostId: 'local' },
        ],
        truncated: false,
      },
      'workspace.list': {
        workspaces: [
          {
            id: workspaceId,
            projectId: project.repoId,
            kind: 'worktree',
            name: 'Fixture',
            hostId: 'local',
            path: root,
            branch: 'feature/fixture',
          },
        ],
        truncated: false,
      },
      'terminal.create': { terminalId: 'fixture-terminal' },
      'notifications.show': { delivered: true },
    },
  });
  const mount = async () => {
    host.respond('workspace.list', {
      workspaces: [
        {
          id: workspaceId,
          projectId: project.repoId,
          kind: 'worktree',
          name: 'Fixture',
          hostId: 'local',
          path: root,
          branch: branch || 'feature/fixture',
        },
      ],
      truncated: false,
    });
    const worker = await mountWorker(
      {
        default(api) {
          registerWorkflow(api, async () => roster, {
            directory: async () => privateDir,
            // These existing receipts exercise compatibility with pre-standards records.
            createStandards: async () => undefined,
            findManaged: async (_project, draft) =>
              draft.branch === branch ? { id: workspaceId, path: root } : undefined,
            createManaged: async (args) => {
              creates++;
              branch = args[args.indexOf('--branch') + 1];
              host.respond('workspace.list', {
                workspaces: [
                  {
                    id: workspaceId,
                    projectId: project.repoId,
                    kind: 'worktree',
                    name: 'Fixture',
                    hostId: 'local',
                    path: root,
                    branch,
                  },
                ],
                truncated: false,
              });
            },
            deploy: async (_project, _root, inputs, revision) => {
              deploymentCalls++;
              if (!release) return undefined;
              return {
                key: 'fixture-key',
                version: revision,
                runUrl: 'https://ci.example.test/runs/17',
                at: new Date().toISOString(),
                verified: targets(inputs.scope, inputs.profile).map((target) => ({
                  target,
                  url: project.ci!.versions[target]!,
                })),
              };
            },
            versions: async (_project, inputs, revision) => {
              assert.equal(revision, git('rev-parse', 'HEAD').trim());
              return targets(inputs.scope, inputs.profile).map((target) => ({
                target,
                url: project.ci!.versions[target]!,
              }));
            },
          });
        },
      },
      { host },
    );
    await worker.request('workflow.bind', { bindings });
    return worker;
  };
  return {
    root,
    privateDir,
    workspaceId,
    git,
    mount,
    host,
    close: () => rm(temporary, { recursive: true }),
    creates: () => creates,
    deploymentCalls: () => deploymentCalls,
    release: () => {
      release = true;
    },
  };
}

/** Simulate the provider contract without claiming live service evidence. */
async function collectIntake(
  root: string,
  mode: 'full' | 'logic' | 'custom',
  source = 'issue',
  version = '1',
) {
  const submission = randomUUID();
  const directory = join(root, 'incoming', submission);
  await mkdir(directory, { recursive: true });
  const materials: Material[] = [];
  for (const key of mode === 'full'
    ? ['prd', 'ui', 'api', 'analytics', 'test-doc', 'attachment']
    : ['prd']) {
    const file = key + '.md';
    await writeFile(join(directory, file), key + ' v' + version);
    materials.push({ key, url: 'https://work.example.test/' + key, version, state: 'saved', file });
  }
  await writeJson(join(directory, 'intake.json'), {
    id: 'REQ-COORD-1',
    title: '工作流测试',
    scope: 'all',
    source: 'https://work.example.test/' + source,
    ui: mode === 'full' ? 'yes' : 'no',
    api: mode === 'full' ? 'yes' : 'no',
    analytics: mode === 'full' ? 'yes' : 'no',
    materials,
  });
  return submission;
}

async function writeResult(root: string, workflow: Workflow, id: StageId, omit?: Check['kind']) {
  const run = workflow.runs[id]!;
  const dir = join(root, attemptDir(workflow.inputs, run));
  const node = workflow.coordination!.plan.nodes.find((entry) => entry.id === id)!;
  const checks: Check[] = [];
  for (const target of targets(workflow.inputs.scope, workflow.inputs.profile)) {
    for (const [kind, environment] of endByNode[id] ??
      (id.startsWith('custom-') ? ([['regression', 'test']] as const) : [])) {
      if (
        kind === omit ||
        (workflow.inputs.api === 'no' && (kind === 'mock' || kind === 'api-integration'))
      )
        continue;
      const names =
        kind === 'visual'
          ? ['design', 'actual', 'diff'].map((label) => target + '-' + label + '.png')
          : [target + '-' + kind + '-' + environment + '.md'];
      const png = Buffer.from('89504e470d0a1a0a0000000d494844520000000100000001', 'hex');
      for (const file of names)
        await writeFile(join(dir, file), kind === 'visual' ? png : 'fixture assertion');
      checks.push({
        kind,
        target,
        environment,
        version: workflow.inputs.testVersion || 'fixture',
        status: 'passed',
        files: names,
        details: 'fixture assertion',
      });
    }
  }
  await writeFile(join(dir, node.output), '# Fixture evidence ' + id);
  if (id === 'spec')
    await writeJson(join(dir, 'ownership.json'), {
      implement: ['src/desktop/logic.ts'],
      'ui-build': ['src/desktop/feature.vue'],
      scripts: ['e2e/fixture.spec.ts'],
    });
  await writeJson(join(dir, 'delivery.json'), { state: 'sent', messageId: run.id });
  await writeJson(join(dir, 'result.json'), {
    schemaVersion: 1,
    runId: run.id,
    stage: id,
    status: 'passed',
    summary: 'fixture ' + id,
    report: node.output,
    checks,
  });
}

for (const mode of ['full', 'logic', 'custom', 'manual', 'missing-ci'] as const) {
  test('完整交付 ' + mode + ' 核对审批、部署与真实验收门禁', async () => {
    const fixture = await setup(mode !== 'missing-ci');
    let worker = await fixture.mount();
    try {
      const manual = mode === 'manual' || mode === 'missing-ci';
      const intakeMode = manual ? 'logic' : mode;
      let draft: Draft;
      if (manual) {
        const view = await worker.request('workflow.create', {
          workspaceId: fixture.workspaceId,
          inputs: {
            ...emptyInputs,
            id: 'REQ-COORD-1',
            title: '通用测试',
            prd: '修复筛选',
            scope: 'all',
            ui: 'no',
            api: 'yes',
            contract: 'API v1',
            analytics: 'no',
          },
        });
        assert.ok(view.workflow?.coordination?.manual);
        draft = (await worker.request('coordinator.drafts')).drafts[0];
      } else {
        const submission = await collectIntake(fixture.privateDir, intakeMode);
        draft = await worker.request('coordinator.intake', { submission });
      }
      if (mode === 'logic') {
        const remove: StageId[] = ['design', 'visual', 'ui-build'];
        draft.plan.nodes = draft.plan.nodes
          .filter(({ id }) => !remove.includes(id))
          .map((node) => ({ ...node, needs: node.needs.filter((id) => !remove.includes(id)) }));
      }
      if (mode === 'custom') {
        draft.plan.nodes.push({
          id: 'custom-performance',
          label: '专项性能回归',
          role: 'qa',
          phase: 'verify',
          needs: ['e2e'],
          enabled: true,
          input: [],
          output: 'report.md',
          pass: '检查性能回归',
          writes: [],
          approval: false,
        });
      }
      const start = { project: draft.project, id: draft.id, plan: draft.plan };
      if (!manual) {
        await worker.request('coordinator.start', start);
        const next = await collectIntake(fixture.privateDir, intakeMode, 'alias');
        await worker.request('coordinator.intake', { submission: next });
        const repeated = await worker.request('coordinator.start', start);
        assert.equal(repeated.workspaceId, fixture.workspaceId);
        assert.equal(fixture.creates(), 1);
        assert.equal(fixture.host.callsOf('terminal.create').length, 1);
      }
      const view = () => worker.request('workflow.view', { id: draft.id });
      const advance = async () => {
        const latest = await view();
        return worker.request('workflow.run', {
          workspaceId: fixture.workspaceId,
          id: draft.id,
          revision: latest.workflow!.revision,
        });
      };
      const approvals = async (gate: StageId | 'spec-review' | 'signoff') => {
        const latest = await view();
        return worker.request('workflow.confirm', {
          workspaceId: fixture.workspaceId,
          id: draft.id,
          revision: latest.workflow!.revision,
          gate,
          by: 'Fixture owner',
          note: 'Evidence reviewed',
        });
      };
      let current = await view();
      assert.equal(
        current.stages.some(({ id }) => id === 'design'),
        mode !== 'logic',
      );
      assert.equal(current.workflow!.runs.implement, undefined);
      const seen = new Set<string>();
      const handle = async () => {
        current = await advance();
        for (const [id, run] of Object.entries(current.workflow!.runs)) {
          if (!run || run.outcome || seen.has(run.id) || run.stage === 'deploy') continue;
          seen.add(run.id);
          if (run.stage === 'analytics') assert.equal(run.botId, analyticsBot.id);
          if (run.stage === 'integrate') {
            await writeFile(join(fixture.root, 'src/desktop/logic.ts'), '// release scope');
            fixture.git('add', 'src/desktop/logic.ts');
            fixture.git('commit', '--allow-empty', '-qm', 'fixture feature');
          }
          await writeResult(fixture.root, current.workflow!, id as StageId);
        }
        for (const { id, state } of (await view()).stages) {
          if (state === 'review') await approvals(id);
        }
        return current;
      };
      for (let index = 0; index < 8; index++) await handle();
      if (!manual) assert.equal(fixture.host.callsOf('notifications.show').length, 1);
      assert.equal((await view()).workflow!.runs.implement, undefined);
      current = await approvals('spec-review');
      assert.equal(
        current.stages.filter(({ state }) => state === 'queued').length,
        mode === 'full' ? 3 : 2,
      );
      for (let index = 0; index < 5 && !fixture.deploymentCalls(); index++) {
        await handle();
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      if (mode === 'missing-ci') {
        const blocked = await view();
        assert.equal(blocked.stages.find(({ id }) => id === 'deploy')?.state, 'blocked');
        assert.equal(blocked.workflow?.runs.e2e, undefined);
        assert.equal(fixture.deploymentCalls(), 0);
        return;
      }
      assert.ok(fixture.deploymentCalls());
      assert.equal((await view()).workflow!.runs.e2e, undefined);
      const deploymentId = (await view()).workflow!.runs.deploy!.id;
      worker.deactivate();
      worker = await fixture.mount();
      assert.equal((await view()).workflow!.runs.deploy?.id, deploymentId);
      fixture.release();
      for (let index = 0; index < 14; index++) {
        await handle();
        const latest = await view();
        if (latest.stages.every(({ state }) => ['done', 'skipped'].includes(state))) break;
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      if (mode === 'full') {
        const before = await view();
        const failed = before.workflow!.runs.e2e!;
        const failure = join(fixture.root, attemptDir(before.workflow!.inputs, failed));
        const firstImplementation = before.workflow!.runs.implement!.id;
        const scripts = before.workflow!.runs.scripts!.id;
        await writeFile(
          join(failure, 'approved-failure.md'),
          'Fixture AC-1 approved, negative assertion',
        );
        await writeJson(join(failure, 'result.json'), {
          schemaVersion: 1,
          runId: failed.id,
          stage: 'e2e',
          status: 'failed',
          summary: 'Fixture behaviour regression',
          report: 'report.md',
          checks: [],
          repair: { stage: 'implement', evidence: 'approved-failure.md' },
        });
        const retried = await advance();
        assert.notEqual(retried.workflow!.runs.implement!.id, firstImplementation);
        assert.equal(retried.workflow!.runs.scripts!.id, scripts);
        assert.equal(retried.workflow!.runs.e2e, undefined);
        assert.equal(retried.workflow!.review?.by, 'Fixture owner');
        if (!manual) assert.equal(fixture.host.callsOf('notifications.show').length, 1);
        for (let index = 0; index < 16; index++) {
          await handle();
          const latest = await view();
          if (latest.stages.every(({ state }) => ['done', 'skipped'].includes(state))) break;
          await new Promise((resolve) => setTimeout(resolve, 15));
        }
      }
      await advance();
      current = await view();
      if (mode !== 'full') assert.equal(current.workflow!.runs.deploy!.id, deploymentId);
      else assert.notEqual(current.workflow!.runs.deploy!.id, deploymentId);
      assert.ok(current.workflow!.inputs.testVersion);
      assert.equal(current.stages.find(({ id }) => id === 'e2e')?.state, 'done');
      if (mode === 'full')
        assert.equal(current.stages.find(({ id }) => id === 'analytics')?.state, 'done');
      if (mode === 'custom')
        assert.equal(current.stages.find(({ id }) => id === 'custom-performance')?.state, 'done');
      if (!manual) assert.equal(fixture.host.callsOf('notifications.show').length, 2);
      assert.equal((await approvals('signoff')).workflow?.signoff?.by, 'Fixture owner');
      if (manual) return;
      const refresh = await collectIntake(fixture.privateDir, intakeMode, 'issue', '2');
      await worker.request('coordinator.intake', { submission: refresh });
      await worker.request('coordinator.start', start);
      const changed = await view();
      assert.equal(changed.workflow?.signoff, undefined);
      assert.equal(changed.workflow?.review, undefined);
      assert.equal(changed.workflow?.inputs.testVersion, '');
      assert.equal(fixture.creates(), 1);
      const saved = await readJson<Draft>(
        join(fixture.privateDir, 'drafts', 'example--REQ-COORD-1.json'),
      );
      assert.ok(saved?.started);
    } finally {
      worker.deactivate();
      await fixture.close();
    }
  });
}

test('预览拒绝循环和丢失的必需产物', () => {
  const input: Pick<Inputs, 'ui' | 'api' | 'analytics'> = {
    ui: 'yes',
    api: 'yes',
    analytics: 'yes',
  };
  const cyclic = defaultPlan(input);
  cyclic.nodes.find(({ id }) => id === 'clarify')!.needs = ['spec'];
  assert.throws(() => validatePlan(cyclic, input), /循环/);
  const missing = defaultPlan(input);
  missing.nodes.find(({ id }) => id === 'e2e')!.needs = ['cases', 'scripts'];
  assert.throws(() => validatePlan(missing, input), /缺少必需产物 deploy/);
  const disabled = defaultPlan(input);
  disabled.nodes.find(({ id }) => id === 'design')!.enabled = false;
  assert.throws(() => validatePlan(disabled, input), /缺少必验节点 design/);
});
