import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, mkdir, readdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import type { OrcaWorkerApi } from 'orca/worker';

import { scopes, type Profile } from './config';
import { buildBrief } from './brief';
import {
  attemptDir,
  createWorkflow,
  inside,
  listWorkflows,
  loadWorkflow,
  localRoot,
  persist,
  prdDigest,
  queueDir,
  readJson,
  readProfile,
  requirementDir,
  taskCard,
  validateInputs,
  verifiedOutcome,
  workspacePath,
  writeJson,
} from './files';
import {
  activeStates,
  emptyInputs,
  canRun,
  canRunNode,
  canReview,
  canSignOff,
  changedStages,
  descendants,
  invalidate,
  roleIds,
  stageIds,
  stages,
  roles,
  stageView,
  workflowStage,
  workflowIds,
  targets,
  type Binding,
  type Bot,
  type Inputs,
  type Confirmation,
  type Delivery,
  type Run,
  type LegacyStageId,
  type StageId,
  type Workflow,
} from './model';
import type { View } from './protocol';
import {
  applyProjectSettings,
  changedSnapshots,
  configuredProjects,
  intake,
  privateRoot,
  type Draft,
  type Project,
} from './coordinator-intake';
import { defaultPlan, validatePlan } from './plan';
import {
  capabilityBrief, currentStandards, dependencyState, validateStageSkills,
  type Dependencies, type DependencyView, type Probe, type Standards,
} from './readiness';
import {
  assertReleaseScope,
  codeState,
  head,
  runningVersions,
  testDeployment,
} from './test-deployment';

function localMaterials(inputs: Inputs): Record<string, string> {
  return Object.fromEntries(
    Object.entries({
      prd: inputs.prdVersion,
      ui: inputs.design,
      api: inputs.contract,
      analytics: inputs.tracking,
      'test-doc': inputs.existingCases,
    }).filter(([, value]) => Boolean(value)),
  );
}

const dispatchEntry = fileURLToPath(new URL('../scripts/dispatch.mjs', import.meta.url));
const exec = promisify(execFile);
const bindingKey = 'fixed-bots-v1';
const bindingRevisionKey = 'bot-binding-revisions-v1';
const bundle = '/Applications/Orca.app/Contents/Resources/bin/orca';
const uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const sendWindowMs = 150_000;
const coordinatedResultWindowMs = 45 * 60_000;
let stopScheduler: (() => void) | undefined;

type Workspace = {
  id: string;
  displayName: string;
  branch: string;
  root: string;
  repoId?: string | null;
  profile: Profile;
};
type Selection = { workspace: Workspace; record: Workflow; all: Workflow[] };

function scopeConfiguration(profile: Profile | undefined) {
  if (!profile) return undefined;
  return { ...profile, dependencies: undefined };
}

function cliPath(): string {
  const configured = process.env.ORCA_CLI_COMMAND;
  if (configured) return configured;
  if (process.platform === 'darwin' && existsSync(bundle)) return bundle;
  return process.platform === 'linux' ? 'orca-ide' : 'orca';
}

async function bots(): Promise<Bot[]> {
  const { stdout } = await exec(cliPath(), ['bot', 'list', '--environment', 'local', '--json'], {
    timeout: 12_000,
    maxBuffer: 2 * 1024 * 1024,
  });
  const response = JSON.parse(stdout);
  if (!response.ok || !Array.isArray(response.result?.bots))
    throw new Error('无法读取 Orca Bot 名单');
  return response.result.bots.flatMap((raw: Bot & { server?: unknown }) =>
    !raw.server &&
    uuid.test(raw.id) &&
    typeof raw.name === 'string' &&
    typeof raw.agent === 'string'
      ? [{ id: raw.id, name: raw.name, agent: raw.agent, paused: Boolean(raw.paused) }]
      : [],
  );
}

async function visibleMcp(botId: string) {
  const { stdout } = await exec(cliPath(), ['bot', 'tools', '--bot', botId, '--environment', 'local', '--json'], {
    timeout: 12_000, maxBuffer: 2 * 1024 * 1024,
  });
  const response = JSON.parse(stdout);
  const { own, inherited, problems, hostMcpWorkspaceKey } = response.result ?? {};
  if (!response.ok || !Array.isArray(own) || !Array.isArray(inherited))
    throw new Error('无法读取 Orca Bot 可见工具');
  const rows = [...own, ...inherited];
  const servers = rows.flatMap((row) => typeof row?.name === 'string' &&
    row.enabled !== false && !row.error && !['disabled', 'failed', 'needs_auth'].includes(row.status)
    ? [row.name] : []).sort();
  const inaccessible = Array.isArray(problems) ? problems.flatMap((problem) =>
    typeof problem?.name === 'string' ? [problem.name] : []) : [];
  return {
    servers: servers.filter((name) => !inaccessible.includes(name)),
    fingerprint: createHash('sha256').update(JSON.stringify([own, inherited, problems, hostMcpWorkspaceKey])).digest('hex'),
  };
}

type SelectedStage = {
  stage: StageId;
  botId: string;
  dependencies?: Dependencies;
  locks?: Standards['locks'];
};

function confirmation(by: string, note: string): Confirmation {
  if (
    typeof by !== 'string' ||
    typeof note !== 'string' ||
    !by.trim() ||
    !note.trim() ||
    by.length > 120 ||
    note.length > 4000
  ) {
    throw new Error('请填写确认人，以及可追溯的结论或出处');
  }
  return { by: by.trim(), note: note.trim(), at: new Date().toISOString() };
}

function activeIn(records: Workflow[]) {
  return records.flatMap((record) =>
    workflowIds(record)
      .filter((id) => activeStates.includes(stageView(record, id).state))
      .map((id) => ({
        id,
        testUrl: record.inputs.testUrl,
      })),
  );
}

function hasActive(record: Workflow): boolean {
  return activeIn([record]).length > 0;
}

/** Reflect dispatch receipts and verified artifacts without trusting terminal status as acceptance. */
async function collect(root: string, record: Workflow): Promise<string[]> {
  const messages: string[] = [];
  let changed = false;
  for (const id of workflowIds(record)) {
    const run = record.runs[id];
    if (!run) continue;
    const directory = attemptDir(record.inputs, run);
    try {
      const receipt = await readJson<Delivery>(await inside(root, directory + '/delivery.json'));
      if (
        receipt &&
        ['sent', 'rejected', 'uncertain'].includes(receipt.state) &&
        JSON.stringify(receipt) !== JSON.stringify(run.delivery) &&
        !(
          run.delivery?.state === 'uncertain' &&
          run.delivery?.messageId &&
          run.delivery.messageId === receipt.messageId
        )
      ) {
        run.delivery = receipt;
        if (receipt.state === 'sent' && receipt.chatId && uuid.test(receipt.chatId)) {
          (record.chats ??= {})[run.dependencies?.role ?? workflowStage(record, id).role] = {
            botId: run.botId,
            chatId: receipt.chatId,
          };
        }
        changed = true;
      } else if (
        id !== 'deploy' &&
        !run.delivery &&
        Date.now() - Date.parse(run.startedAt) > sendWindowMs
      ) {
        run.delivery = { state: 'uncertain', error: '派单回执超时。请核对 Bot 会话后处理。' };
        changed = true;
      }

      const verified = await verifiedOutcome(root, record.inputs, run, record);
      if (verified && run.fingerprint !== verified.fingerprint) {
        if (run.fingerprint && record.coordination && hasActive(record)) {
          messages.push(
            workflowStage(record, id).label + ' 的证据已变化，当前批次完成后将重新验证',
          );
          continue;
        }
        if (run.fingerprint) {
          record.revision++;
          invalidateDownstream(record, id);
        }
        run.outcome = verified.outcome;
        if (run.dependencies && verified.outcome.capabilityBlocked) {
          record.capabilityRecheck = [...new Set([...(record.capabilityRecheck ?? []), id])];
        }
        if (run.stage === 'integrate') {
          if (record.coordination && verified.outcome.status === 'passed') {
            record.coordination.revision = await codeState(
              root,
              record.coordination.plan.nodes.flatMap(({ enabled, writes }) =>
                enabled ? writes : [],
              ),
            );
          }
        }
        run.fingerprint = verified.fingerprint;
        delete run.confirmation;
        changed = true;
      } else if (!verified && run.outcome) {
        throw new Error('已登记的运行产物缺失');
      } else if (
        !verified &&
        record.coordination &&
        id !== 'deploy' &&
        run.delivery?.state === 'sent' &&
        Date.now() - Date.parse(run.startedAt) > coordinatedResultWindowMs
      ) {
        run.delivery = {
          ...run.delivery,
          state: 'uncertain',
          error: '阶段未在预计时间内交付证据，请核对原 Bot 会话和文件后恢复',
        };
        changed = true;
      }
    } catch (error) {
      messages.push(workflowStage(record, id).label + '：' + explain(error));
      if (record.coordination && !run.outcome && run.delivery?.state !== 'uncertain') {
        run.delivery = {
          state: 'uncertain',
          error: '产物校验未通过：' + explain(error).slice(0, 250),
        };
        changed = true;
      }
      if (run.outcome) {
        invalidateDownstream(record, id);
        delete run.outcome;
        if (record.coordination) {
          run.delivery = { state: 'uncertain', error: '历史产物变化，需要复验' };
        }
        delete run.fingerprint;
        delete run.confirmation;
        changed = true;
      }
    }
  }
  try {
    const observed = await prdDigest(root, record.inputs);
    if (record.prdDigest !== observed) {
      if (hasActive(record)) {
        messages.push('PRD 文件已变更，等正在运行的任务结束后将重新澄清');
      } else {
        invalidate(record, ['clarify']);
        record.prdDigest = observed;
        record.revision++;
        changed = true;
      }
    }
  } catch (error) {
    messages.push('PRD：' + explain(error));
  }
  if (changed) await persist(root, record);
  return messages;
}

function invalidateDownstream(record: Workflow, stage: StageId) {
  invalidate(
    record,
    workflowIds(record).filter((id) => workflowStage(record, id).needs.includes(stage)),
  );
  if (
    record.coordination &&
    record.coordination.plan.nodes.some(({ id, phase }) => id === stage && phase === 'plan')
  ) {
    const writes = record.coordination.plan.nodes
      .filter(({ phase }) => phase !== 'plan')
      .map(({ id }) => id);
    invalidate(record, writes);
    delete record.review;
  } else if (stage === 'spec' || stage === 'cases') {
    delete record.review;
  }
  delete record.signoff;
}

function explain(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function shellArgument(value: string): string {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

async function launch(
  orca: OrcaWorkerApi,
  workspace: Workspace,
  record: Workflow,
  selected: SelectedStage[],
): Promise<void> {
  if (!existsSync(dispatchEntry)) throw new Error('插件缺少本地派单程序');
  const batch = randomUUID();
  const queue = await inside(workspace.root, queueDir(batch));
  await mkdir(queue, { recursive: true });
  const jobs = [];
  const attempts: Run[] = [];
  // A stable title is scoped to both the worktree and the specific requirement.
  const tag = createHash('sha256')
    .update(workspace.root + '\0' + record.createdAt)
    .digest('hex')
    .slice(0, 10);

  for (const { stage, botId, dependencies, locks } of selected) {
    const run: Run = { id: randomUUID(), stage, botId, batch, startedAt: new Date().toISOString() };
    if (dependencies) run.dependencies = dependencies;
    if (record.standards && locks) Object.assign(record.standards.locks, locks);
    const directory = attemptDir(record.inputs, run);
    const chat = record.chats?.[dependencies?.role ?? workflowStage(record, stage).role];
    const safe = await inside(workspace.root, directory);
    await mkdir(safe, { recursive: true });
    const brief = buildBrief(workspace.root, record, run);
    await writeFile(resolve(safe, 'brief.md'), brief, { flag: 'wx', mode: 0o600 });
    jobs.push({
      runId: run.id,
      botId,
      subject: '前端工作流 ' + record.inputs.id + ' · ' + tag,
      directory,
      ...(dependencies ? {
        skillManifest: dependencies.manifest,
        skills: dependencies.skills,
        briefDigest: createHash('sha256').update(brief).digest('hex'),
      } : {}),
      ...(chat?.botId === botId && uuid.test(chat.chatId) ? { chatId: chat.chatId } : {}),
    });
    attempts.push(run);
  }
  await writeJson(resolve(queue, 'jobs.json'), { root: workspace.root, runs: jobs });
  for (const run of attempts) record.runs[run.stage] = run;
  if (record.capabilityRecheck) {
    record.capabilityRecheck = record.capabilityRecheck.filter((stage) => !attempts.some((run) => run.stage === stage));
  }
  if (record.stale) {
    record.stale = record.stale.filter((id) => !attempts.some(({ stage }) => id === stage));
  }
  delete record.signoff;
  await persist(workspace.root, record);

  try {
    await orca.host.call('terminal.create', {
      workspaceId: workspace.id,
      title: '工作流派单 ' + record.inputs.id,
      command: 'exec node ' + shellArgument(dispatchEntry) + ' ' + shellArgument(batch),
    });
  } catch (error) {
    const code = (error as { code?: string } | null)?.code;
    const refused =
      code &&
      ['capability_denied', 'not_permitted', 'invalid_params', 'unknown_method'].includes(code);
    for (const run of attempts) {
      run.delivery = {
        state: refused ? 'rejected' : 'uncertain',
        error: '未取得 Orca 调度终端回执：' + explain(error).slice(0, 350),
      };
    }
    await persist(workspace.root, record);
  }
}

function deliverySummary(record: Workflow): string {
  const parts = [
    '# ' + record.inputs.id + ' ' + record.inputs.title + ' · 交付签收',
    '',
    'PRD 版本 ' + record.inputs.prdVersion,
    '',
    '测试环境 ' + record.inputs.testUrl + ' · 部署版本 ' + record.inputs.testVersion,
    '',
    ...(record.coordination
      ? [
          '需求 ' + record.coordination.source,
          '',
          '测试流水线 ' + (record.coordination.deployment?.runUrl ?? '待核验'),
          '',
          '改动摘要见集成报告，埋点报告分别记录浏览器上报与所配置数据源入库。',
          '',
        ]
      : []),
    ...workflowIds(record).map((id) => {
      const run = record.runs[id];
      const report = run?.outcome?.report;
      const outcome = stageView(record, id);
      const link =
        run && report ? ' · [证据](runs/' + id + '/' + run.id + '/' + encodeURI(report) + ')' : '';
      return (
        '- ' + workflowStage(record, id).label + ' · ' + outcome.reason.replaceAll('\n', ' ') + link
      );
    }),
    '',
    '签收人 ' + record.signoff?.by + ' · ' + record.signoff?.at,
    '',
    record.signoff?.note ?? '',
    '',
  ];
  return parts.join('\n');
}

/** Register workspace-scoped operations. Serialise transitions across all open panel instances. */
export default function activate(orca: OrcaWorkerApi): void {
  stopScheduler = registerWorkflow(orca, bots, { scheduled: true });
}

export function deactivate(): void {
  stopScheduler?.();
}

/** Keep the Orca transport injectable for the file-backed workflow tests. */
export function registerWorkflow(
  orca: OrcaWorkerApi,
  listBots: () => Promise<Bot[]>,
  runtime: {
    scheduled?: boolean;
    directory?: () => Promise<string>;
    deploy?: typeof testDeployment;
    versions?: typeof runningVersions;
    mcp?: typeof visibleMcp;
    createStandards?: (root: string, analytics?: Project['analyticsEvidence']) => Promise<Standards | undefined>;
    findManaged?: (
      project: Project,
      draft: Draft,
    ) => Promise<{ id: string; path: string } | undefined>;
    createManaged?: (args: string[]) => Promise<void>;
  } = {},
): () => void {
  const directory = runtime.directory ?? privateRoot;
  const ensureDeployment = runtime.deploy ?? testDeployment;
  const readVersions = runtime.versions ?? runningVersions;
  const createStandards = runtime.createStandards ?? currentStandards;
  let pending = Promise.resolve<unknown>(undefined);

  function serial<T>(operation: () => Promise<T>): Promise<T> {
    const result = pending.then(operation);
    pending = result.catch(() => undefined);
    return result;
  }

  async function current(expect?: string): Promise<Workspace | null> {
    const context = await orca.host.call('workspace.readContext');
    if (!context?.workspaceId) return null;
    if (expect && context.workspaceId !== expect)
      throw new Error('当前工作区已切换，请重新选择需求');
    const list = await orca.host.call('workspace.list');
    const item = list.workspaces.find((workspace) => workspace.id === context.workspaceId);
    if (!item || item.hostId !== 'local') {
      throw new Error('请选择本机 Git 工作区');
    }
    const root = await localRoot(item.path);
    return {
      id: item.id,
      repoId: item.projectId,
      profile: await readProfile(root),
      displayName: context.displayName,
      branch: context.branch,
      root,
    };
  }

  async function bindings(): Promise<Binding> {
    const value = await orca.storage.get(bindingKey);
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Binding) : {};
  }

  async function bindingRevisions(): Promise<Partial<Record<keyof Binding, string>>> {
    const value = await orca.storage.get(bindingRevisionKey);
    return value && typeof value === 'object' && !Array.isArray(value)
      ? value as Partial<Record<keyof Binding, string>> : {};
  }

  function stageBot(record: Workflow, stage: StageId, roster: Bot[], mapping: Binding) {
    const node = record.coordination?.plan.nodes.find(({ id }) => id === stage);
    const role = !record.coordination && stage === 'analytics' && record.inputs.analyticsMode === 'parity'
      ? 'analytics-parity' : workflowStage(record, stage).role;
    return roster.find((entry) => entry.id === (node?.botId ?? mapping[role]) && !entry.paused);
  }

  async function checkDependencies(
    workspace: Workspace, record: Workflow, stage: StageId, bot: Bot | undefined, install = false,
  ): ReturnType<typeof dependencyState> {
    try {
      const role = !record.coordination && stage === 'analytics' && record.inputs.analyticsMode === 'parity'
        ? 'analytics-parity' : workflowStage(record, stage).role;
      if (record.standards?.analytics && ['tracking', 'e2e', 'analytics'].includes(stage)) {
        const project = await projectFor(workspace);
        if (JSON.stringify(project?.analyticsEvidence) !== JSON.stringify(record.standards.analytics) ||
            project?.analyticsProject !== record.inputs.analyticsProject ||
            (project?.analyticsSecondaryProject ?? '') !== (record.inputs.analyticsSecondaryProject ?? '')) {
          return { view: { state: 'missing', skills: [], tools: [], reason: '本机测试数据源配置已变化，请应用当前 Skill 与项目配置' } };
        }
      }
      return await dependencyState({
        state: await directory(), workspace: workspace.root, workspaceId: workspace.id,
        record, stage, bot, bindingRevision: (await bindingRevisions())[role],
        mcp: runtime.mcp ?? visibleMcp, install,
      });
    } catch (error) {
      return { view: { state: 'missing', skills: [], tools: [], reason: explain(error) } } satisfies {
        view: DependencyView;
      };
    }
  }

  async function records(workspace: Workspace) {
    const all = await listWorkflows(workspace.root, workspace.profile);
    const warnings = new Map<string, string[]>();
    for (const record of all) {
      const messages = await collect(workspace.root, record);
      if (messages.length) warnings.set(record.inputs.id, messages);
    }
    return { all, warnings };
  }

  async function view(id?: string): Promise<View> {
    const mapping = await bindings();
    const blank = {
      workspace: null,
      requirements: [],
      workflow: null,
      stages: [],
      bindings: mapping,
    };
    let workspace;
    try {
      workspace = await current();
    } catch (error) {
      return { ...blank, message: explain(error) };
    }
    if (!workspace) return blank;
    const { all, warnings } = await records(workspace);
    const selected =
      (id ? all.find(({ inputs }) => inputs.id === id) : undefined) ?? all[0] ?? null;
    const entries = selected ? workflowIds(selected).map((stage) => stageView(selected, stage)) : [];
    let dependencies: View['dependencies'];
    if (selected?.standards) {
      const ready = entries.filter(({ id, state, run }) =>
        id !== 'deploy' && ['ready', 'blocked', 'failed'].includes(state) && (!run || !selected.coordination),
      );
      if (ready.length) {
        const roster = await listBots().catch(() => []);
        dependencies = Object.fromEntries(await Promise.all(ready.map(async ({ id }) => [
          id,
          (await checkDependencies(workspace, selected, id, stageBot(selected, id, roster, mapping))).view,
        ])));
      }
    }
    return {
      workspace: { id: workspace.id, displayName: workspace.displayName, branch: workspace.branch },
      profile: workspace.profile,
      requirements: all.map(({ inputs: { id, title, scope } }) => ({ id, title, scope })),
      workflow: selected,
      stages: entries.map((entry) => {
        const readiness = dependencies?.[entry.id];
        if (entry.state !== 'ready' || !readiness || readiness.state === 'ready') return entry;
        return {
          ...entry,
          state: readiness.state === 'probing' ? 'waiting' as const : 'blocked' as const,
          reason: readiness.reason ?? '等待本阶段依赖就绪',
        };
      }),
      ...(dependencies ? { dependencies } : {}),
      bindings: mapping,
      ...(selected && warnings.has(selected.inputs.id)
        ? { message: warnings.get(selected.inputs.id)?.join('\n') }
        : {}),
    };
  }

  async function select(input: {
    workspaceId: string;
    id: string;
    revision: number;
  }): Promise<Selection> {
    const workspace = await current(input.workspaceId);
    if (!workspace) throw new Error('请先打开目标工作区');
    const { all } = await records(workspace);
    const record = all.find(({ inputs }) => inputs.id === input.id);
    if (!record) throw new Error('当前工作区没有此需求');
    if (record.revision !== input.revision) throw new Error('输入已更新，请刷新后重试');
    return { workspace, record, all };
  }

  let ticking = false;
  const inFlightDeployments = new Set<string>();

  /** Keep one coordinated requirement on a shared test URL through its acceptance. */
  async function environmentSlot(workspace: Workspace, record: Workflow, release = false) {
    if (!record.inputs.testUrl) return true;
    const owner = record.coordination!.project + '/' + record.inputs.id;
    const root = await directory();
    await mkdir(await inside(root, 'environments'), { recursive: true, mode: 0o700 });
    const url = new URL(record.inputs.testUrl);
    const key = createHash('sha256').update(url.origin).digest('hex').slice(0, 24);
    const file = await inside(root, 'environments/' + key + '.json');
    const lease = await readJson<{ owner: string; workspaceId: string; released?: boolean }>(file);
    if (lease && !lease.released && (lease.owner !== owner || lease.workspaceId !== workspace.id)) {
      return false;
    }
    if (release && (!lease || lease.released)) return true;
    if (!lease || lease.released || release)
      await writeJson(file, {
        owner,
        workspaceId: workspace.id,
        released: release,
      });
    return true;
  }

  /** Locate a named Orca workspace without changing the visible worktree. */
  async function workspaceFor(draft: Draft): Promise<Workspace> {
    const { workspaces } = await orca.host.call('workspace.list');
    const ref = 'refs/heads/' + draft.branch;
    const item = workspaces.find(
      (row) =>
        row.hostId === 'local' &&
        (draft.local || row.kind === 'worktree') &&
        row.projectId === (draft.repoId ?? row.projectId) &&
        (draft.local
          ? row.id === draft.workspaceId && (row.branch === draft.branch || row.branch === ref)
          : row.branch === ref || row.branch === draft.branch) &&
        (row.id === draft.workspaceId || row.path === draft.root),
    );
    if (!item) throw new Error('未找到对应的本机需求 worktree');
    const root = await localRoot(item.path);
    if (root !== (await localRoot(draft.root ?? item.path)))
      throw new Error('需求工作区位置已变化');
    const profile = await readProfile(root);
    if (JSON.stringify(scopeConfiguration(profile)) !== JSON.stringify(scopeConfiguration(draft.inputs.profile)))
      throw new Error('目标工作区配置与建档时不一致，请核对归档、目标和写入范围');
    return {
      id: item.id,
      root,
      repoId: item.projectId,
      profile,
      branch: item.branch ?? ref,
      displayName: item.name,
    };
  }

  /** Persist draft by repository and requirement number, not by the input alias. */
  async function draftPath(root: string, project: string, id: string): Promise<string> {
    if (!/^[a-z][a-z0-9-]{0,45}$/.test(project) || !/^[A-Z0-9][A-Z0-9_-]{0,59}$/.test(id)) {
      throw new Error('项目或需求编号无效');
    }
    const parent = await inside(root, 'drafts');
    await mkdir(parent, { recursive: true, mode: 0o700 });
    return inside(root, 'drafts/' + project + '--' + id + '.json');
  }

  async function getDraft(project: string, id: string) {
    const root = await directory();
    const file = await draftPath(root, project, id);
    const draft = await readJson<Draft>(file);
    if (!draft) throw new Error('没有找到此需求的协调草稿');
    return { root, file, draft };
  }

  async function verifyProject(root: string, draft: { project: string }): Promise<Project> {
    const project = (await configuredProjects(root)).find(({ key }) => key === draft.project);
    if (!project) throw new Error('需求项目配置已移除');
    return project;
  }

  async function projectFor(workspace: Workspace): Promise<Project | undefined> {
    if (!workspace.repoId) return undefined;
    return (await configuredProjects(await directory())).find(
      ({ repoId }) => repoId === workspace.repoId,
    );
  }

  async function checkedDraft(workspace: Workspace, record: Workflow): Promise<Draft> {
    const state = record.coordination!;
    const { draft } = await getDraft(state.project, record.inputs.id);
    const owned = await workspaceFor(draft);
    if (
      !draft.started ||
      owned.id !== workspace.id ||
      owned.root !== workspace.root ||
      draft.inputs.scope !== record.inputs.scope ||
      JSON.stringify(scopeConfiguration(draft.inputs.profile)) !== JSON.stringify(scopeConfiguration(record.inputs.profile))
    )
      throw new Error('工作流未登记在此工作区，无法调度或审批');
    return draft;
  }

  async function deploymentProject(workspace: Workspace, record: Workflow) {
    const project = await projectFor(workspace);
    if (
      !project?.testUrl ||
      project.testUrl !== record.inputs.testUrl ||
      !targets(record.inputs.scope, record.inputs.profile).every(
        (target) => project.ci?.versions[target],
      )
    )
      return undefined;
    return project;
  }

  function approvalKey(record: Workflow): string {
    const state = record.coordination!;
    return createHash('sha256')
      .update(
        JSON.stringify([
          record.review,
          state.plan,
          state.baseCommit,
          state.materials,
          record.prdDigest,
          ...(record.standards ? [record.standards.manifest, record.standards.analytics ?? null] : []),
        ]),
      )
      .digest('hex');
  }

  async function findManaged(
    project: Project,
    draft: Draft,
  ): Promise<{ id: string; path: string } | undefined> {
    if (runtime.findManaged) return runtime.findManaged(project, draft);
    const { stdout } = await exec(
      cliPath(),
      ['worktree', 'list', '--environment', 'local', '--repo', 'id:' + project.repoId, '--json'],
      { maxBuffer: 4 * 1024 * 1024, timeout: 12_000 },
    );
    const data = JSON.parse(stdout);
    if (!data.ok || !Array.isArray(data.result?.worktrees) || data.result.truncated) {
      throw new Error('无法完整核对 Orca worktree，请检查项目登记');
    }
    const found = data.result.worktrees.find(
      (row: { branch: string }) =>
        row.branch === 'refs/heads/' + draft.branch || row.branch === draft.branch,
    );
    return found && { id: found.id, path: found.path };
  }

  /** A deterministic Git branch and saved intent recover worktree creation after an interruption. */
  async function startDraft(projectKey: string, id: string, candidate?: Draft['plan']) {
    const { root, file, draft } = await getDraft(projectKey, id);
    if (draft.local) throw new Error('本机面板需求不重复创建工作区');
    const project = await verifyProject(root, draft);
    if (!draft.started && candidate) draft.plan = validatePlan(candidate, draft.inputs);
    await validateStageSkills(root, draft.plan);
    let found = await findManaged(project, draft);
    if (!found) {
      if (draft.started || (draft.creating && !draft.createRequestId)) {
        throw new Error('已有 worktree 创建意图，未找到原 worktree，请先核对 Orca 和 Git 分支');
      }
      draft.creating = true;
      await writeJson(file, draft);
      const args = [
        'worktree',
        'create',
        '--environment',
        'local',
        '--repo',
        'id:' + project.repoId,
        '--name',
        draft.id,
        '--branch',
        draft.branch,
        '--base-branch',
        project.baseBranch,
        '--no-parent',
        '--reference',
        draft.source,
        '--json',
      ];
      if (draft.createRequestId) args.push('--retry-request', draft.createRequestId);
      try {
        if (runtime.createManaged) await runtime.createManaged(args);
        else await exec(cliPath(), args, { timeout: 85_000, maxBuffer: 4 * 1024 * 1024 });
      } catch (error) {
        found = await findManaged(project, draft);
        if (!found) {
          const cliError = error as { stdout?: string; killed?: boolean };
          const response = cliError.stdout ? JSON.parse(cliError.stdout) : undefined;
          const recovery = response?.error?.data?.recovery;
          const request = recovery?.requestId ?? response?.error?.data?.requestId;
          if (typeof request === 'string' && uuid.test(request)) draft.createRequestId = request;
          if (
            ['invalid_argument', 'not_found', 'permission_denied'].includes(response?.error?.code)
          ) {
            delete draft.creating;
            delete draft.createRequestId;
          }
          await writeJson(file, draft);
          throw new Error(
            'Orca worktree 创建未确认：' + (response?.error?.message ?? '请核对原操作回执'),
          );
        }
      }
      found ??= await findManaged(project, draft);
      if (!found) throw new Error('Orca 创建没有返回可核对的 worktree');
    }
    draft.workspaceId = found.id;
    draft.root = found.path;
    const workspace = await workspaceFor(draft);
    draft.workspaceId = workspace.id;
    const standards = await createStandards(root, project.analyticsEvidence);
    const record = await createWorkflow(workspace.root, draft.inputs, standards);
    if (!record.coordination) {
      if (Object.keys(record.runs).length) throw new Error('发现已有手动流程，请先审核迁移');
      record.coordination = {
        source: draft.source,
        project: draft.project,
        index: draft.index,
        materials: draft.available,
        plan: draft.plan,
        snapshots: draft.snapshots,
        baseCommit: await head(workspace.root),
      };
      await persist(workspace.root, record);
    }
    draft.started = true;
    delete draft.creating;
    delete draft.createRequestId;
    await writeJson(file, draft);
    await advance(workspace, record, draft);
    return draft;
  }

  /** Apply refreshed source versions only after the previous attempts have completed. */
  async function syncDraft(workspace: Workspace, record: Workflow, draft?: Draft) {
    if (!draft || hasActive(record)) return;
    const state = record.coordination!;
    const modified = new Set(
      [...Object.keys(state.materials), ...Object.keys(draft.available)].filter(
        (key) => state.materials[key] !== draft.available[key],
      ),
    );
    const inputs = { ...draft.inputs, testVersion: record.inputs.testVersion };
    const affected = changedStages(record.inputs, inputs);
    for (const node of state.plan.nodes) {
      if (node.input.some((key) => modified.has(key))) affected.push(node.id);
    }
    if (
      record.inputs.scope !== inputs.scope ||
      JSON.stringify(record.inputs.profile) !== JSON.stringify(inputs.profile)
    )
      throw new Error('恢复需求的目标端发生变化，需要人工确认');
    validatePlan(state.plan, inputs);
    const refreshIndex = state.index !== draft.index;
    state.materials = { ...draft.available };
    state.index = draft.index;
    state.snapshots = draft.snapshots;
    if (!affected.length) {
      if (refreshIndex) await persist(workspace.root, record);
      return;
    }
    record.inputs = inputs;
    record.prdDigest = await prdDigest(workspace.root, inputs);
    record.revision++;
    invalidate(record, affected);
    await writeFile(
      await inside(
        workspace.root,
        requirementDir(inputs.scope, inputs.id, inputs.profile) + '/00-task.md',
      ),
      taskCard(record.inputs, record.createdAt),
      { mode: 0o600 },
    );
    await persist(workspace.root, record);
  }

  /** Expire changed source snapshots, code and a superseded running test deployment. */
  async function observeVersions(workspace: Workspace, record: Workflow, freshRuntime = false) {
    const state = record.coordination!;
    if (hasActive(record) && !freshRuntime) return;
    const paths = state.plan.nodes.flatMap(({ enabled, writes }) => (enabled ? writes : []));
    const changed = state.snapshots?.length
      ? await changedSnapshots(await directory(), state.index, state.snapshots)
      : new Set<string>();
    const unavailable = [...changed].filter((key) => Boolean(state.materials[key]));
    const invalid = state.plan.nodes
      .filter(({ input }) => input.some((key) => unavailable.includes(key)))
      .map(({ id }) => id);
    for (const key of unavailable) delete state.materials[key];
    if (state.revision && (await codeState(workspace.root, paths)) !== state.revision)
      invalid.push('integrate');
    if (invalid.length) {
      if (unavailable.length) state.materials = { ...state.materials };
      invalidate(record, invalid);
      record.revision++;
      await persist(workspace.root, record);
      return;
    }
    if (
      state.deployment &&
      (freshRuntime || Date.now() - (state.runtimeCheckedAt ?? 0) >= 30_000)
    ) {
      const project = await deploymentProject(workspace, record);
      try {
        if (!project) throw new Error('测试环境配置缺失或已变化');
        await readVersions(project, record.inputs, state.deployment.version);
        state.runtimeCheckedAt = Date.now();
      } catch {
        // Hold the old evidence as stale. Redeploying the same commit is left to the configured CI.
        invalidate(record, ['deploy']);
        state.runtimeCheckedAt = Date.now();
        record.revision++;
        await persist(workspace.root, record);
        throw new Error('测试站运行版本已变化或暂不可读，已撤销旧验收结论');
      }
      await persist(workspace.root, record);
    }
  }

  /** Import the Spec's proposed assignment before the owner reviews it. */
  async function proposeOwnership(workspace: Workspace, record: Workflow) {
    const state = record.coordination!;
    const spec = record.runs.spec;
    if (!spec?.outcome || spec.outcome.status !== 'passed' || record.review) return;
    const needs = state.plan.nodes.filter(
      ({ id, enabled, writes }) =>
        ['implement', 'ui-build', 'scripts'].includes(id) && enabled && !writes.length,
    );
    if (!needs.length) return;
    const artifact = await inside(
      workspace.root,
      attemptDir(record.inputs, spec) + '/ownership.json',
    );
    const proposal = await readJson<Partial<Record<StageId, string[]>>>(artifact);
    if (!proposal) return;
    const planned = validatePlan(
      {
        nodes: state.plan.nodes.map((node) =>
          needs.includes(node) && Array.isArray(proposal[node.id])
            ? { ...node, writes: proposal[node.id]! }
            : node,
        ),
      },
      record.inputs,
    );
    if (JSON.stringify(planned) === JSON.stringify(state.plan)) return;
    state.plan = planned;
    record.revision++;
    await persist(workspace.root, record);
  }

  /** Record a single deployment intent before contacting CI, and independently verify the running SHA. */
  async function deploy(workspace: Workspace, record: Workflow, project: Project) {
    const state = record.coordination!;
    const paths = state.plan.nodes.flatMap(({ enabled, writes }) => (enabled ? writes : []));
    const revision = await head(workspace.root);
    let run = record.runs.deploy;
    if (run?.deployCommit && run.deployCommit !== revision) {
      const dir = attemptDir(record.inputs, run);
      await writeJson(await inside(workspace.root, dir + '/result.json'), {
        schemaVersion: 1,
        stage: 'deploy',
        runId: run.id,
        status: 'blocked',
        summary: '部署意图登记后代码版本已变更，需重新集成与复验',
        report: '',
        checks: [],
      });
      return;
    }
    if (run && inFlightDeployments.has(run.id)) return;
    await assertReleaseScope(workspace.root, state.baseCommit ?? '', paths);
    if (!state.revision || (await codeState(workspace.root, paths)) !== state.revision) {
      throw new Error('测试发布提交与集成证据不一致');
    }
    if (!run) {
      run = {
        id: randomUUID(),
        stage: 'deploy',
        botId: '',
        batch: randomUUID(),
        startedAt: new Date().toISOString(),
        deployCommit: revision,
      };
      const folder = await inside(workspace.root, attemptDir(record.inputs, run));
      await mkdir(folder, { recursive: true });
      run.delivery = { state: 'sent' };
      record.runs.deploy = run;
      await persist(workspace.root, record);
    }
    const attempt = run;
    inFlightDeployments.add(attempt.id);
    // Outside the transition queue so a CI timeout cannot block approvals or panel refresh.
    void ensureDeployment(project, workspace.root, record.inputs, revision)
      .then(
        (receipt) =>
          serial(async () => {
            if (!receipt) return;
            const latest = await loadWorkflow(
              workspace.root,
              record.inputs.scope,
              record.inputs.id,
              record.inputs.profile,
            );
            if (latest?.runs.deploy?.id !== attempt.id || (await head(workspace.root)) !== revision)
              return;
            const deployment = latest.coordination!;
            const dir = attemptDir(latest.inputs, attempt);
            const verified = receipt.verified;
            const report = deployment.plan.nodes.find(({ id }) => id === 'deploy')!.output;
            const reportPath = await inside(workspace.root, dir + '/' + report);
            await mkdir(resolve(reportPath, '..'), { recursive: true });
            await writeFile(
              reportPath,
              [
                '# 测试部署核验',
                '',
                receipt.runUrl,
                '',
                '提交 ' + revision,
                ...verified.map(({ target, url }) => '- ' + target + ' ' + url),
                '',
              ].join('\n'),
              { mode: 0o600 },
            );
            deployment.deployment = receipt;
            deployment.runtimeCheckedAt = Date.now();
            latest.inputs.testVersion = receipt.version;
            await writeJson(await inside(workspace.root, dir + '/result.json'), {
              schemaVersion: 1,
              stage: 'deploy',
              runId: attempt.id,
              status: 'passed',
              summary: '各端运行版本与 CI 提交一致',
              report,
              checks: verified.map(({ target }) => ({
                kind: 'deployment',
                status: 'passed',
                target,
                environment: 'test',
                version: receipt.version,
                files: [report],
                details: 'CI 回执与运行版本端点一致',
              })),
            });
            await writeFile(
              await inside(
                workspace.root,
                requirementDir(latest.inputs.scope, latest.inputs.id, latest.inputs.profile) +
                  '/00-task.md',
              ),
              taskCard(latest.inputs, latest.createdAt),
              { mode: 0o600 },
            );
            await persist(workspace.root, latest);
          }),
        (error) =>
          serial(async () => {
            const latest = await loadWorkflow(
              workspace.root,
              record.inputs.scope,
              record.inputs.id,
              record.inputs.profile,
            );
            if (latest?.runs.deploy?.id !== attempt.id) return;
            await writeJson(
              await inside(workspace.root, attemptDir(latest.inputs, attempt) + '/result.json'),
              {
                schemaVersion: 1,
                stage: 'deploy',
                runId: attempt.id,
                status: 'blocked',
                summary: (error instanceof Error && !('cmd' in error)
                  ? error.message
                  : '测试流水线适配器未返回可验证回执'
                ).slice(0, 400),
                report: '',
                checks: [],
              },
            );
          }),
      )
      .catch((error) => console.error('测试部署记录失败', error))
      .finally(() => inFlightDeployments.delete(attempt.id));
  }

  /** Deduplicate owner decisions and group the gaps that currently stop progress. */
  async function notify(
    workspace: Workspace,
    record: Workflow,
    key: string,
    title: string,
    body: string,
  ) {
    const state = record.coordination!;
    const fingerprint = createHash('sha256')
      .update(JSON.stringify([key, record.revision, body]))
      .digest('hex');
    if (state.blocker === fingerprint) return;
    const folder = requirementDir(record.inputs.scope, record.inputs.id, record.inputs.profile);
    const entry = [
      '# ' + title,
      '',
      body,
      '',
      '需求 ' + state.source,
      '',
      'Worktree ' + workspace.branch,
      '',
      '证据 ' + folder,
      '',
      '请在「前端交付工作流」打开当前需求及相应节点。',
    ].join('\n');
    await writeFile(await inside(workspace.root, folder + '/80-owner-review.md'), entry, {
      mode: 0o600,
    });
    state.blocker = fingerprint;
    await persist(workspace.root, record);
    await orca.host
      .call('notifications.show', {
        title: record.inputs.id + ' · ' + title,
        body:
          body.slice(0, 350) +
          '\n需求 ' +
          state.source +
          '\nWorktree ' +
          workspace.branch +
          '\n' +
          folder +
          '/80-owner-review.md',
      })
      .catch((error) => console.error('工作流审核通知未送达', error));
  }

  /** Advance only verified prerequisites. Ordinary activity stays in Orca and its artifacts. */
  async function advance(workspace: Workspace, record: Workflow, draft?: Draft) {
    const state = record.coordination;
    if (!state) return;
    const registered = await checkedDraft(workspace, record);
    draft ??= registered;
    const warnings = await collect(workspace.root, record);
    const pendingApprovalChanges = draft && draft.index !== state.index;
    if (pendingApprovalChanges && !hasActive(record)) {
      try {
        await syncDraft(workspace, record, draft);
      } catch (error) {
        await notify(
          workspace,
          record,
          'source-scope',
          '需要决定资料范围变化',
          explain(error) + '。建议核对适用的节点和前端范围，确认后从原需求恢复。',
        );
        return;
      }
    }
    await observeVersions(workspace, record).catch((error) => warnings.push(explain(error)));
    await proposeOwnership(workspace, record).catch((error) =>
      warnings.push('文件分工 · ' + explain(error)),
    );
    if (record.review && registered.approved !== approvalKey(record))
      throw new Error('未找到此方案的本机审批记录，请重开联合审核');
    const nodes = state.plan.nodes;
    for (const path of nodes.flatMap(({ writes }) => writes)) await inside(workspace.root, path);
    const stageViews = () => nodes.map(({ id }) => stageView(record, id));
    let entries = stageViews();
    const active = entries.filter(({ state }) => activeStates.includes(state)).map(({ id }) => id);
    if (!active.length && record.review) {
      const failing = entries.find(
        ({ run, id }) =>
          run?.outcome?.repair &&
          (['visual', 'e2e', 'analytics', 'regression'].includes(id) || id.startsWith('custom-')),
      );
      const repair = failing?.run?.outcome?.repair;
      if (
        failing?.run &&
        repair &&
        !failing.run.delivery?.error &&
        nodes.some(({ id, writes, enabled }) => id === repair.stage && enabled && writes.length) &&
        (state.repairs?.[failing.id] ?? 0) < 2
      ) {
        (state.repairs ??= {})[failing.id] = (state.repairs?.[failing.id] ?? 0) + 1;
        (state.repairNotes ??= {})[repair.stage] =
          attemptDir(record.inputs, failing.run) + '/' + repair.evidence;
        invalidate(record, [repair.stage]);
        delete state.revision;
        record.revision++;
        await persist(workspace.root, record);
        entries = stageViews();
      }
    }
    if (record.signoff) {
      await environmentSlot(workspace, record, true);
      return;
    }
    if (!record.review && canReview(record) && !warnings.length) {
      await notify(
        workspace,
        record,
        'proposal',
        '实施方案联合审核',
        '请决定是否批准澄清结论、Spec、用例和文件分工。建议逐项核对当前节点报告。批准后自动派发业务、UI 及 E2E 脚本。',
      );
      return;
    }
    if (canSignOff(record) && !warnings.length) {
      await notify(
        workspace,
        record,
        'delivery',
        '测试环境交付审核',
        '请决定是否签收当前测试版本 ' +
          record.inputs.testVersion +
          '。建议核对部署、联调、回归及适用的视觉与对账报告。签收后生成交付摘要。',
      );
      return;
    }
    const deployment = entries.find(({ id }) => id === 'deploy');
    if (
      !warnings.length &&
      deployment &&
      (['ready', 'running'].includes(deployment.state) || state.deploymentConfigMissing)
    ) {
      const project = await deploymentProject(workspace, record);
      if (Boolean(state.deploymentConfigMissing) === Boolean(project)) {
        state.deploymentConfigMissing = !project;
        await persist(workspace.root, record);
        entries = stageViews();
      }
      if (project) {
        try {
          if (!(await environmentSlot(workspace, record))) return;
          await deploy(workspace, record, project);
          return;
        } catch (error) {
          warnings.push('测试发布 · ' + explain(error));
        }
      }
    }
    const roster = await listBots();
    const mapping = await bindings();
    const ready = warnings.length
      ? []
      : entries.filter(({ id, state }) => id !== 'deploy' && state === 'ready');
    const selected: SelectedStage[] = [];
    const missing = [];
    for (const entry of ready) {
      const node = nodes.find(({ id }) => id === entry.id)!;
      const name = roles[node.role];
      const bot = stageBot(record, node.id, roster, mapping);
      if (!bot) {
        missing.push(node.label + ' 需要可用的 ' + name);
        continue;
      }
      const botId = bot.id;
      if (!canRunNode(record, node.id, active)) continue;
      if (
        selected.some((job) => job.botId === botId) ||
        nodes.some((other) => active.includes(other.id) && record.runs[other.id]?.botId === botId)
      )
        continue;
      if (record.standards) {
        const dependencies = await checkDependencies(workspace, record, node.id, bot, true);
        if (dependencies.view.state !== 'ready' || !dependencies.snapshot) {
          missing.push(node.label + ' · ' + name + ' · ' + dependencies.view.reason);
          continue;
        }
        selected.push({ stage: node.id, botId, dependencies: dependencies.snapshot, locks: dependencies.pendingLocks });
      } else {
        selected.push({ stage: node.id, botId });
      }
      active.push(node.id);
    }
    if (selected.length) await launch(orca, workspace, record, selected);
    if (
      selected.length ||
      active.some((id) =>
        ['queued', 'running'].includes(entries.find((entry) => entry.id === id)?.state ?? ''),
      )
    )
      return;
    const blockers = [
      ...warnings,
      ...missing,
      ...entries
        .filter(({ state }) => ['blocked', 'failed', 'uncertain', 'review'].includes(state))
        .map(({ id, reason }) => workflowStage(record, id).label + ' · ' + reason),
      ...entries
        .filter(({ reason }) => /^(缺少已核验资料|等待确认是否涉及|请补充|请指定)/.test(reason))
        .map(({ id, reason }) => workflowStage(record, id).label + ' · ' + reason),
    ];
    if (draft?.gaps.length && blockers.some((issue) => /缺少|等待确认/.test(issue))) {
      blockers.push(...draft.gaps);
    }
    if (
      state.deploymentConfigMissing &&
      !warnings.some((warning) => warning.startsWith('测试发布'))
    )
      blockers.push('集成已通过，待配置测试流水线和各端运行版本查询');
    const planned = entries.every(
      ({ id, state }) =>
        nodes.find((node) => node.id === id)?.phase !== 'plan' ||
        ['done', 'skipped'].includes(state),
    );
    if (!record.review && planned && !canReview(record) && !blockers.length) {
      const writers = nodes.filter(
        ({ phase, writes, enabled, id }) =>
          phase === 'build' &&
          enabled &&
          ['implement', 'ui-build', 'scripts'].includes(id) &&
          !writes.length,
      );
      if (writers.length)
        blockers.push('请补齐文件分工：' + writers.map(({ label }) => label).join('、'));
    }
    if (blockers.length)
      await notify(
        workspace,
        record,
        'blocker',
        '需要处理的事项',
        '请核对：' +
          [...new Set(blockers)].join('；') +
          '。建议补齐授权、资料或决策后按原需求恢复。条件满足后自动继续受影响节点。',
      );
  }

  /** Resume only active coordinated requirements after a worker or Orca restart. */
  async function tick() {
    if (ticking) return;
    ticking = true;
    try {
      await serial(async () => {
        const root = await directory();
        const dir = await inside(root, 'drafts');
        const files = await readdir(dir).catch((error) => {
          if (error.code === 'ENOENT') return [];
          throw error;
        });
        for (const name of files.filter((entry) => entry.endsWith('.json'))) {
          try {
            const draft = await readJson<Draft>(await inside(root, 'drafts/' + name));
            if (!draft?.started) continue;
            const workspace = await workspaceFor(draft);
            const record = await loadWorkflow(
              workspace.root,
              draft.inputs.scope,
              draft.id,
              draft.inputs.profile,
            );
            if (record) await advance(workspace, record, draft);
          } catch (error) {
            console.error('协调流程恢复失败', name, explain(error));
          }
        }
      });
    } finally {
      ticking = false;
    }
  }

  const executeTick = () =>
    void tick().catch((error) => orca.log('协调调度失败 ' + explain(error)));
  const timer = runtime.scheduled ? setInterval(executeTick, 5000) : undefined;
  timer?.unref();
  const subscription = timer ? orca.events.on('workspace.changed', executeTick) : undefined;
  if (timer) executeTick();

  orca.panels.handle('coordinator.intake', ({ submission }) =>
    serial(async () => {
      const root = await directory();
      const projects = await configuredProjects(root);
      const next = await intake(root, submission, projects, async ({ repoId }) => {
        const { projects } = await orca.host.call('project.list', undefined);
        const item = projects.find(
          ({ id, kind, hostId }) => id === repoId && kind === 'git' && hostId === 'local',
        );
        if (!item) throw new Error('Orca 未登记此本机 Git 仓库');
        return readProfile(await localRoot(item.path));
      });
      const file = await draftPath(root, next.project, next.id);
      const prior = await readJson<Draft>(file);
      if (prior && prior.inputs.scope !== next.inputs.scope && (prior.started || prior.creating)) {
        throw new Error('恢复需求的端与原始配置不同，请先确认变化');
      }
      const draft = prior
        ? {
            ...prior,
            inputs: next.inputs,
            index: next.index,
            available: next.available,
            snapshots: next.snapshots,
            gaps: next.gaps,
            plan: prior.started ? prior.plan : validatePlan(prior.plan, next.inputs),
          }
        : next;
      await writeJson(file, draft);
      return draft;
    }),
  );
  orca.panels.handle('coordinator.drafts', () =>
    serial(async () => {
      const root = await directory();
      const dir = await inside(root, 'drafts');
      const records = await readdir(dir).catch((error) => {
        if (error.code === 'ENOENT') return [];
        throw error;
      });
      const drafts = await Promise.all(
        records
          .filter((name) => name.endsWith('.json'))
          .map(async (name) => readJson<Draft>(await inside(root, 'drafts/' + name))),
      );
      return { drafts: drafts.filter((draft): draft is Draft => Boolean(draft)) };
    }),
  );
  orca.panels.handle('coordinator.reopen-review', (input) =>
    serial(async () => {
      const { workspace, record } = await select(input);
      if (!record.coordination || hasActive(record) || !record.review) {
        throw new Error('当前没有可重开的方案审核，或仍有任务正在进行');
      }
      await checkedDraft(workspace, record);
      const reason = confirmation(input.by, input.note);
      await writeJson(
        await inside(
          workspace.root,
          requirementDir(record.inputs.scope, record.inputs.id, record.inputs.profile) +
            '/review-reopened-' +
            record.revision +
            '.json',
        ),
        reason,
      );
      invalidate(
        record,
        record.coordination.plan.nodes.filter(({ phase }) => phase !== 'plan').map(({ id }) => id),
      );
      delete record.review;
      delete record.coordination.revision;
      record.revision++;
      await persist(workspace.root, record);
      return view(record.inputs.id);
    }),
  );
  orca.panels.handle('coordinator.start', ({ project, id, plan }) =>
    serial(() => startDraft(project, id, plan)),
  );
  orca.panels.handle('coordinator.open', ({ project, id }) =>
    serial(async () => {
      const { draft } = await getDraft(project, id);
      const workspace = await workspaceFor(draft);
      return orca.host.call('workspace.open', { workspaceId: workspace.id });
    }),
  );
  orca.panels.handle('coordinator.plan', (input) =>
    serial(async () => {
      const { workspace, record } = await select(input);
      const state = record.coordination;
      if (!state || hasActive(record)) throw new Error('请等当前批次结束后调整流程');
      await checkedDraft(workspace, record);
      if (record.review) throw new Error('方案已审批，调整前需重开 Spec 联合审核');
      const proposed = validatePlan(input.plan, record.inputs);
      await validateStageSkills(await directory(), proposed, record.standards);
      const changed = state.plan.nodes.filter(
        (old) =>
          JSON.stringify(old) !== JSON.stringify(proposed.nodes.find(({ id }) => id === old.id)),
      );
      invalidate(
        record,
        changed.map(({ id }) => id),
      );
      state.plan = proposed;
      record.revision++;
      await persist(workspace.root, record);
      const { root, file, draft } = await getDraft(state.project, record.inputs.id);
      void root;
      draft.plan = proposed;
      await writeJson(file, draft);
      await advance(workspace, record);
      return view(record.inputs.id);
    }),
  );

  orca.panels.handle('workflow.view', (input) => serial(() => view(input?.id)));
  orca.panels.handle('workflow.bots', listBots);
  orca.panels.handle('workflow.bind', ({ bindings: proposed }) =>
    serial(async () => {
      const roster = await listBots();
      if (!proposed || typeof proposed !== 'object') throw new Error('Bot 绑定内容无效');
      const next: Binding = {};
      const used = new Set<string>();
      for (const role of roleIds) {
        const id = proposed[role];
        if (!id) continue;
        if (!roster.some((bot) => bot.id === id) || used.has(id)) {
          throw new Error('请为每个角色选择不同的本机 Orca Bot');
        }
        next[role] = id;
        used.add(id);
      }
      const prior = await bindings();
      const revisions = await bindingRevisions();
      for (const role of roleIds) {
        if (next[role] !== prior[role]) revisions[role] = randomUUID();
      }
      await orca.storage.set(bindingRevisionKey, revisions);
      await orca.storage.set(bindingKey, next);
      return next;
    }),
  );
  orca.panels.handle('workflow.create', (input) =>
    serial(async () => {
      const workspace = await current(input.workspaceId);
      if (!workspace) throw new Error('请先打开目标工作区');
      const inputs = validateInputs(input.inputs, workspace.profile);
      inputs.testVersion = '';
      const old = await loadWorkflow(workspace.root, undefined, inputs.id, workspace.profile);
      if (old) return view(old.inputs.id);
      if (workspace.profile.mode === 'clarify') {
        applyProjectSettings(inputs);
        const record = await createWorkflow(workspace.root, inputs, await createStandards(await directory()));
        return view(record.inputs.id);
      }
      const baseCommit = await head(workspace.root);
      const project = await projectFor(workspace);
      applyProjectSettings(inputs, project);
      const record = await createWorkflow(
        workspace.root, inputs, await createStandards(await directory(), project?.analyticsEvidence),
      );
      const projectKey =
        'local-' + createHash('sha256').update(workspace.id).digest('hex').slice(0, 24);
      const source = '面板录入';
      const indexed = localMaterials(inputs);
      const plan = validatePlan(defaultPlan(inputs), inputs);
      const draft: Draft = {
        id: inputs.id,
        project: projectKey,
        source,
        inputs,
        index: '',
        available: indexed,
        plan,
        gaps: [],
        snapshots: [],
        local: true,
        started: true,
        workspaceId: workspace.id,
        root: workspace.root,
        repoId: workspace.repoId ?? undefined,
        branch: workspace.branch,
      };
      record.coordination = {
        project: projectKey,
        source,
        index: '',
        materials: indexed,
        plan,
        baseCommit,
        manual: true,
      };
      await writeJson(await draftPath(await directory(), projectKey, inputs.id), draft);
      await persist(workspace.root, record);
      return view(record.inputs.id);
    }),
  );
  orca.panels.handle('workflow.update', (input) =>
    serial(async () => {
      const { workspace, record } = await select(input);
      const state = record.coordination;
      if (state && !state.manual) throw new Error('请通过协调 Bot 重新采集资料');
      const local = state ? await checkedDraft(workspace, record) : undefined;
      if (hasActive(record)) throw new Error('请先等待已派发任务结束');
      const next = validateInputs(
        {
          ...input.inputs,
          id: record.inputs.id,
          scope: record.inputs.scope,
        },
        record.inputs.profile,
      );
      next.testVersion = record.inputs.testVersion;
      applyProjectSettings(next, local ? await projectFor(workspace) : undefined);
      const digest = await prdDigest(workspace.root, next);
      const affected = changedStages(record.inputs, next);
      if (digest !== record.prdDigest) affected.push('clarify');
      if (!affected.length) return view(next.id);
      if (state && local) {
        if (
          next.ui !== record.inputs.ui ||
          next.api !== record.inputs.api ||
          next.analytics !== record.inputs.analytics ||
          next.analyticsMode !== record.inputs.analyticsMode
        ) {
          state.plan = validatePlan(defaultPlan(next), next);
          affected.push('clarify');
        }
        if (next.testUrl !== record.inputs.testUrl) affected.push('deploy');
        state.materials = localMaterials(next);
        local.inputs = { ...next };
        local.available = state.materials;
        local.plan = state.plan;
        await writeJson(await draftPath(await directory(), state.project, next.id), local);
      }
      record.inputs = next;
      invalidate(record, affected);
      record.prdDigest = digest;
      record.revision++;
      const path = await inside(
        workspace.root,
        requirementDir(next.scope, next.id, next.profile) + '/00-task.md',
      );
      await writeFile(path, taskCard(next, record.createdAt), { mode: 0o600 });
      await persist(workspace.root, record);
      return view(next.id);
    }),
  );
  orca.panels.handle('workflow.run', (input) =>
    serial(async () => {
      const { workspace, record, all } = await select(input);
      if ((await prdDigest(workspace.root, record.inputs)) !== record.prdDigest) {
        throw new Error('PRD 已更新，正等待运行结束。');
      }
      if (record.coordination) {
        await advance(workspace, record);
        return view(record.inputs.id);
      }
      if (input.stage && !stageIds.includes(input.stage as LegacyStageId))
        throw new Error('阶段无效');
      const roster = await listBots();
      const mapping = await bindings();
      const active = activeIn(all).filter(({ id }) => stageIds.includes(id as LegacyStageId)) as {
        id: LegacyStageId;
        testUrl: string;
      }[];
      const selected: SelectedStage[] = [];
      const reasons: string[] = [];
      for (const id of input.stage ? [input.stage as LegacyStageId] : stageIds) {
        if (!workflowIds(record).includes(id)) continue;
        const currentStage = stageView(record, id);
        if (
          !(
            currentStage.state === 'ready' ||
            (input.stage && ['failed', 'blocked'].includes(currentStage.state))
          )
        )
          continue;
        const bot = stageBot(record, id, roster, mapping);
        if (!bot) {
          reasons.push(stages[id].label + ' 缺少已绑定且可用的 Bot');
          continue;
        }
        if (!canRun(id, record.inputs.testUrl, active)) {
          reasons.push(stages[id].label + ' 等待执行槽位或共享测试环境');
          continue;
        }
        if (record.standards) {
          const dependencies = await checkDependencies(workspace, record, id, bot, true);
          if (dependencies.view.state !== 'ready' || !dependencies.snapshot) {
            reasons.push(stages[id].label + ' · ' + dependencies.view.reason);
            continue;
          }
          selected.push({ stage: id, botId: bot.id, dependencies: dependencies.snapshot, locks: dependencies.pendingLocks });
        } else {
          selected.push({ stage: id, botId: bot.id });
        }
        active.push({ id, testUrl: record.inputs.testUrl });
      }
      if (!selected.length) throw new Error(reasons.join('；') || '当前没有可启动的阶段');
      await launch(orca, workspace, record, selected);
      return view(record.inputs.id);
    }),
  );
  orca.panels.handle('workflow.skills.prepare', (input) =>
    serial(async () => {
      const { workspace, record, all } = await select(input);
      if (!record.standards || input.stage === 'deploy' || !workflowIds(record).includes(input.stage))
        throw new Error('该阶段不使用 Skill 就绪检查');
      if (record.coordination) await checkedDraft(workspace, record);
      const entry = stageView(record, input.stage);
      if (entry.state !== 'ready' && (record.coordination || !['failed', 'blocked'].includes(entry.state)))
        throw new Error('请先满足本阶段的业务前置条件');
      const bot = stageBot(record, input.stage, await listBots(), await bindings());
      const prepared = await checkDependencies(workspace, record, input.stage, bot, true);
      if (!bot || !prepared.snapshot) throw new Error(prepared.view.reason ?? 'Bot 未就绪');
      if (prepared.view.state !== 'needs-probe') return view(record.inputs.id);
      if (all.some((item) => workflowIds(item).some((stage) =>
        item.runs[stage]?.botId === bot.id && activeStates.includes(stageView(item, stage).state),
      ))) throw new Error('请等待该 Bot 当前运行结束');
      if (record.coordination && prepared.snapshot.tools.includes('browser-test')) {
        await observeVersions(workspace, record, true);
        if (record.inputs.testVersion !== prepared.snapshot.deployment)
          throw new Error('部署版本已变化，请刷新后重新检查');
        if (!(await environmentSlot(workspace, record))) throw new Error('共享测试环境正在使用');
      }

      const id = randomUUID();
      const batch = randomUUID();
      const queue = queueDir(batch);
      const probe: Probe = { id, directory: queue + '/probe', at: Date.now() };
      const root = await directory();
      const probes = await inside(root, 'skill-probes');
      await mkdir(probes, { recursive: true, mode: 0o700 });
      const folder = await inside(workspace.root, probe.directory);
      await mkdir(folder, { recursive: true, mode: 0o700 });
      const brief = capabilityBrief(record, prepared.snapshot, bot.id, probe);
      await writeFile(resolve(folder, 'brief.md'), brief, { flag: 'wx', mode: 0o600 });
      await writeJson(await inside(workspace.root, queue + '/jobs.json'), {
        root: workspace.root,
        runs: [{
          directory: probe.directory, runId: id, botId: bot.id, subject: '前端工作流能力验证 · ' + id,
          skillManifest: prepared.snapshot.manifest,
          skills: prepared.snapshot.skills,
          briefDigest: createHash('sha256').update(brief).digest('hex'),
        }],
      });
      if (prepared.pendingLocks) Object.assign(record.standards.locks, prepared.pendingLocks);
      await persist(workspace.root, record);
      await writeJson(await inside(root, 'skill-probes/' + prepared.snapshot.readinessKey + '.json'), probe);
      try {
        await orca.host.call('terminal.create', {
          workspaceId: workspace.id,
          title: 'Bot 能力检查 ' + input.stage,
          command: 'exec node ' + shellArgument(dispatchEntry) + ' ' + shellArgument(batch),
        });
      } catch (error) {
        const code = (error as { code?: string } | null)?.code;
        if (code && ['capability_denied', 'not_permitted', 'invalid_params', 'unknown_method'].includes(code)) {
          await writeJson(resolve(folder, 'delivery.json'), { state: 'rejected' });
        }
        throw error;
      }
      return view(record.inputs.id);
    }),
  );
  orca.panels.handle('workflow.skills.upgrade', (input) =>
    serial(async () => {
      const { workspace, record } = await select(input);
      if (hasActive(record)) throw new Error('请等本需求当前运行结束');
      if (record.coordination) await checkedDraft(workspace, record);
      const root = await directory();
      const project = record.inputs.profile?.mode === 'delivery' ? await projectFor(workspace) : undefined;
      const next = await currentStandards(root, project?.analyticsEvidence);
      const previous = record.standards;
      const before = record.inputs;
      const updatedProfile = before.profile && { ...before.profile, dependencies: workspace.profile.dependencies };
      const updated = { ...before, profile: updatedProfile };
      if (project || record.coordination) applyProjectSettings(updated, project);
      const profileChanged = JSON.stringify(updatedProfile) !== JSON.stringify(before.profile);
      const sourcesChanged = JSON.stringify(next.analytics) !== JSON.stringify(previous?.analytics) ||
        before.analyticsProject !== updated.analyticsProject ||
        before.analyticsSecondaryProject !== updated.analyticsSecondaryProject ||
        before.analyticsMode !== updated.analyticsMode;
      const changedLocks = Object.keys({ ...next.locks, ...previous?.locks }).filter(
        (skill) => next.locks[skill]?.digest !== previous?.locks[skill]?.digest,
      );
      if (previous && previous.manifest === next.manifest && !profileChanged && !sourcesChanged &&
          !changedLocks.length && before.testUrl === updated.testUrl) return view(record.inputs.id);
      const affected = workflowIds(record).filter((id) =>
        id === 'deploy' ? before.testUrl !== updated.testUrl :
          !previous || next.manifest !== previous.manifest || profileChanged ||
          (sourcesChanged && ['tracking', 'e2e', 'analytics'].includes(id)) ||
          changedLocks.some((skill) => record.runs[id]?.dependencies?.skills.some(({ id }) => id === skill)),
      );
      const coordination = record.coordination;
      const plan = coordination && validatePlan({
        nodes: coordination.plan.nodes.map((node) =>
          node.id === 'analytics'
            ? { ...node, role: updated.analyticsMode === 'parity' ? 'analytics-parity' : 'analytics',
              ...(before.analyticsMode === updated.analyticsMode ? {} : { botId: undefined }) }
            : node,
        ),
      }, updated);
      record.standards = next;
      record.inputs = updated;
      if (coordination && plan) coordination.plan = plan;
      await validateStageSkills(root, plan, next);
      if (affected.length) invalidate(record, affected);
      if (coordination && plan) {
        const { file, draft } = await getDraft(coordination.project, record.inputs.id);
        draft.inputs = { ...record.inputs };
        draft.plan = plan;
        await writeJson(file, draft);
      }
      record.revision++;
      await writeFile(
        await inside(workspace.root, requirementDir(updated.scope, updated.id, updated.profile) + '/00-task.md'),
        taskCard(record.inputs, record.createdAt), { mode: 0o600 },
      );
      await persist(workspace.root, record);
      if (coordination) await advance(workspace, record);
      return view(record.inputs.id);
    }),
  );
  orca.panels.handle('workflow.confirm', (input) =>
    serial(async () => {
      const { workspace, record } = await select(input);
      const confirmed = confirmation(input.by, input.note);
      const local = record.coordination ? await checkedDraft(workspace, record) : undefined;
      if ((await prdDigest(workspace.root, record.inputs)) !== record.prdDigest) {
        throw new Error('PRD 已更新，请刷新并重新验收');
      }
      if (record.coordination) {
        const revision = record.revision;
        if (local!.index !== record.coordination.index) await syncDraft(workspace, record, local);
        if (record.review && local!.approved !== approvalKey(record))
          throw new Error('未找到此方案的本机审批记录，请重开联合审核');
        await observeVersions(workspace, record, input.gate === 'signoff');
        if (record.revision !== revision) throw new Error('审核证据已变更，请重新核对');
      }
      if (input.gate === 'spec-review') {
        const { all } = await records(workspace);
        if (
          all.some(
            (other) => other.inputs.id !== record.inputs.id && other.review && !other.signoff,
          )
        )
          throw new Error('同一工作区已有通过方案审核的需求，请先签收或重开其审核');
        if (!canReview(record)) {
          throw new Error('请先生成 Spec 和用例');
        }
        if (record.coordination && !record.coordination.baseCommit) {
          record.coordination.baseCommit = await head(workspace.root);
        }
        if (record.review) throw new Error('方案已审批，调整前需重开联合审核');
        record.review = confirmed;
        if (local) {
          local.approved = approvalKey(record);
          await writeJson(await draftPath(await directory(), local.project, local.id), local);
        }
      } else if (input.gate === 'signoff') {
        if (!canSignOff(record)) throw new Error('仍有必验阶段未经确认');
        record.signoff = confirmed;
        const dir = requirementDir(record.inputs.scope, record.inputs.id, record.inputs.profile);
        await writeFile(
          await inside(workspace.root, dir + '/90-delivery.md'),
          deliverySummary(record),
          {
            mode: 0o600,
          },
        );
      } else {
        if (!workflowIds(record).includes(input.gate)) throw new Error('确认阶段无效');
        const gate = stageView(record, input.gate);
        if (gate.state !== 'review' || !gate.run) throw new Error('该阶段尚未准备好供人工确认');
        gate.run.confirmation = confirmed;
      }
      await persist(workspace.root, record);
      if (record.coordination) {
        if (record.signoff) await environmentSlot(workspace, record, true);
        else await advance(workspace, record);
      }
      return view(record.inputs.id);
    }),
  );
  orca.panels.handle('workflow.reopen', (input) =>
    serial(async () => {
      const { workspace, record } = await select(input);
      if (
        record.coordination &&
        input.stage === 'deploy' &&
        record.runs.deploy &&
        !record.runs.deploy.outcome
      ) {
        throw new Error('测试流水线正在核验，恢复使用原发布请求');
      }
      if (!workflowIds(record).includes(input.stage) || !record.runs[input.stage])
        throw new Error('没有可重开的运行');
      const downstreamRunning = descendants([input.stage], record).some(
        (id) => id !== input.stage && activeStates.includes(stageView(record, id).state),
      );
      if (downstreamRunning) throw new Error('请等待依赖此阶段的运行结束后再重开');
      const confirmed = confirmation(input.by, input.note);
      const run = record.runs[input.stage]!;
      await writeJson(
        await inside(workspace.root, attemptDir(record.inputs, run) + '/reopened.json'),
        confirmed,
      );
      invalidate(record, [input.stage]);
      record.revision++;
      await persist(workspace.root, record);
      return view(record.inputs.id);
    }),
  );
  orca.panels.handle('workflow.open', (input) =>
    serial(async () => {
      const { workspace, record } = await select(input);
      const directory = requirementDir(
        record.inputs.scope,
        record.inputs.id,
        record.inputs.profile,
      );
      const path = await inside(workspace.root, directory + '/' + input.path);
      if (!(await lstat(path)).isFile()) throw new Error('产物文件目前不可用');
      return orca.host.call('editor.open', {
        workspaceId: workspace.id,
        path: workspacePath(workspace.root, path),
      });
    }),
  );
  orca.panels.handle('workflow.open-chat', (input) =>
    serial(async () => {
      const { record } = await select(input);
      const run = workflowIds(record).includes(input.stage) ? record.runs[input.stage] : undefined;
      const chatId = run?.delivery?.chatId;
      if (!run || !chatId || !uuid.test(chatId) || !uuid.test(run.botId)) {
        throw new Error('本次运行尚未关联可打开的 Bot 会话');
      }
      const { stdout } = await exec(
        cliPath(),
        ['bot', 'chats', 'open', '--bot', run.botId, chatId, '--focus', '--json'],
        { timeout: 12_000 },
      );
      if (!JSON.parse(stdout).ok) throw new Error('Orca 无法打开此 Bot 会话');
      return { opened: true as const };
    }),
  );
  return () => {
    clearInterval(timer);
    subscription?.dispose();
  };
}
