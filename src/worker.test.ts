import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { mockHost, mountWorker, test } from 'orca/testing';

import { parseProfile } from './config';
import { attemptDir, inside, writeJson } from './files';
import { emptyInputs } from './model';
import { defaultPlan, validatePlan } from './plan';
import { registerWorkflow } from './worker';

async function setup() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'orca-workflow-')));
  execFileSync('git', ['-C', root, 'init', '-q']);
  await writeFile(join(root, 'index.html'), '<h1>Fixture</h1>');
  const workspaceId = 'fixture-workspace';
  const host = mockHost({
    capabilities: ['workspace:read', 'workspace:write', 'terminal:send', 'storage:own'],
    results: {
      'workspace.readContext': {
        workspaceId,
        branch: 'main',
        displayName: 'Fixture',
        terminals: [],
      },
      'workspace.list': {
        workspaces: [
          {
            id: workspaceId,
            hostId: 'local',
            kind: 'worktree',
            name: 'Fixture',
            branch: 'main',
            path: root,
          },
        ],
        truncated: false,
      },
      'terminal.create': { terminalId: 'fixture-terminal' },
    },
  });
  const bot = { id: randomUUID(), name: '现有需求同事', paused: false, agent: 'codex' };
  const worker = await mountWorker(
    { default: (api) => registerWorkflow(api, async () => [bot]) },
    { host },
  );
  const inputs = { ...emptyInputs, id: 'REQ-1', title: '首页空态', prd: '明确首页空态。' };
  return { root, workspaceId, host, worker, bot, inputs };
}

test('普通 Git 仓库仅绑定需求 Bot 即可澄清，不派发实现', async () => {
  const { root, workspaceId, host, worker, bot, inputs } = await setup();
  try {
    await worker.request('workflow.bind', { bindings: { requirement: bot.id } });
    const created = await worker.request('workflow.create', { workspaceId, inputs });
    assert.deepEqual(
      created.stages.map(({ id }) => id),
      ['clarify'],
    );
    const target = { workspaceId, id: inputs.id, revision: created.workflow!.revision };
    await assert.rejects(
      worker.request('workflow.run', { ...target, stage: 'implement' }),
      /没有可启动/,
    );
    const dispatched = await worker.request('workflow.run', target);
    const run = dispatched.workflow!.runs.clarify!;
    assert.equal(run.botId, bot.id);
    assert.equal(host.callsOf('terminal.create').length, 1);
    const dir = join(root, attemptDir(dispatched.workflow!.inputs, run));
    assert.match(await readFile(join(dir, 'brief.md'), 'utf8'), /工作区：.*\n/);
    await writeFile(join(dir, 'report.md'), '现状见 index.html；空态文案待确认。');
    await writeJson(join(dir, 'result.json'), {
      schemaVersion: 1,
      runId: run.id,
      stage: 'clarify',
      status: 'passed',
      summary: '已核对源码',
      report: 'report.md',
      checks: [],
    });
    assert.equal((await worker.request('workflow.view', {})).stages[0].state, 'review');
    const confirmed = await worker.request('workflow.confirm', {
      ...target,
      gate: 'clarify',
      by: '产品',
      note: '接受待决策清单',
    });
    assert.equal(confirmed.stages[0].state, 'done');
    assert.equal(host.callsOf('terminal.create').length, 1);
  } finally {
    worker.deactivate();
    await rm(root, { recursive: true });
  }
});

test('拒绝切错工作区、输入越界和符号链接', async () => {
  const { root, workspaceId, worker, inputs } = await setup();
  try {
    await assert.rejects(
      worker.request('workflow.create', { workspaceId: 'different', inputs }),
      /已切换/,
    );
    await assert.rejects(
      worker.request('workflow.create', {
        workspaceId,
        inputs: { ...inputs, prdKind: 'file', prd: '../private.md' },
      }),
      /相对路径/,
    );
    await symlink(tmpdir(), join(root, 'outside'));
    await assert.rejects(inside(root, 'outside/data.md'), /符号链接/);
    assert.throws(() => parseProfile({ archive: '../other' }), /配置无效/);
    assert.throws(
      () =>
        parseProfile({
          mode: 'delivery',
          targets: [{ id: 'site', label: '站点', paths: ['docs'] }],
        }),
      /模块路径/,
    );
    const profile = parseProfile({
      mode: 'delivery',
      targets: [{ id: 'web', label: '站点', paths: ['src'] }],
    });
    const plan = defaultPlan({ ...inputs, profile });
    for (const path of ['../other', '.git/config', 'src-other/file']) {
      plan.nodes.find(({ id }) => id === 'implement')!.writes = [path];
      assert.throws(() => validatePlan(plan, { ...inputs, profile }), /节点声明无效/);
    }
  } finally {
    worker.deactivate();
    await rm(root, { recursive: true });
  }
});
