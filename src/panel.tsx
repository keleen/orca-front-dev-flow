import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Collapsible,
  EmptyState,
  Heading,
  IconButton,
  Input,
  on,
  plugin,
  Progress,
  read,
  Row,
  Select,
  Separator,
  set,
  Spinner,
  Stack,
  Text,
  Textarea,
  update,
  type PanelContext,
} from 'orca';

import {
  activeStates,
  emptyInputs,
  roleIds,
  roles,
  canReview,
  workflowStage,
  type Binding,
  type Bot,
  type Inputs,
  type StageId,
  type StageView,
  type Workflow,
} from './model';
import type { View } from './protocol';
import type { DependencyView } from './readiness';
import { CoordinatedGraph, StageBadge, WorkflowGraph } from './workflow-graph';
import type { Draft } from './coordinator-intake';
import { scopes } from './config';
import { validatePlan, type Node, type Phase, type Plan } from './plan';

type Mode = 'dashboard' | 'new' | 'edit' | 'bots' | 'coordination';
type Gate = StageId | 'spec-review' | 'signoff';
type Decision = { gate: Gate; reopen: boolean; by: string; note: string };

const state = atom<View | null>(null);
const mode = atom<Mode>('dashboard');
const form = atom<Inputs>(emptyInputs);
const selection = atom<StageId | null>(null);
const decision = atom<Decision | null>(null);
const roster = atom<Bot[]>([]);
const picks = atom<Binding>({});
const busy = atom(false);
const drafts = atom<Draft[]>([]);
const chosenDraft = atom('');
const planDraft = atom<Plan | null>(null);
const planNode = atom<StageId | null>(null);
const addPhase = atom<Phase>('verify');
const notice = atom('');
const upgrade = atom(false);
let refreshVersion = 0;

const applicability = [
  { value: 'pending', label: '待确认' },
  { value: 'yes', label: '涉及' },
  { value: 'no', label: '不适用，已确认' },
];

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function refresh(id?: string): Promise<void> {
  const version = ++refreshVersion;
  const next = await plugin.request('workflow.view', id ? { id } : {});
  if (version !== refreshVersion) return;
  if (read(state)?.workspace?.id !== next.workspace?.id) {
    set(mode, 'dashboard');
    set(selection, null);
    set(decision, null);
  }
  set(state, next);
}

async function action(operation: () => Promise<unknown>): Promise<void> {
  if (read(busy)) return;
  refreshVersion++;
  set(busy, true);
  set(notice, '');
  try {
    await operation();
  } catch (error) {
    set(notice, errorMessage(error));
  } finally {
    set(busy, false);
  }
}

export function setup(ctx: PanelContext): () => void {
  const report = (error: unknown) => set(notice, errorMessage(error));
  ctx.subscriptions.push(
    on('workspace.changed', ({ context }) => {
      if (read(state)?.workspace?.id !== context?.workspaceId) {
        void refresh().catch(report);
      }
    }),
  );
  void refresh().catch(report);
  const timer = setInterval(() => {
    const current = read(state);
    if (
      read(ctx.visible) &&
      !read(busy) &&
      read(mode) === 'dashboard' &&
      (current?.workflow?.coordination ||
        current?.stages.some(({ state }) => activeStates.includes(state)) ||
        Object.values(current?.dependencies ?? {}).some((entry) => entry?.state === 'probing'))
    ) {
      void refresh(current?.workflow?.inputs.id).catch(report);
    }
  }, 4000);
  return () => clearInterval(timer);
}

function target() {
  const snapshot = read(state);
  if (!snapshot?.workspace || !snapshot.workflow) throw new Error('请先选择需求');
  return {
    workspaceId: snapshot.workspace.id,
    id: snapshot.workflow.inputs.id,
    revision: snapshot.workflow.revision,
  };
}

function field<K extends keyof Inputs>(key: K, value: Inputs[K]): void {
  update(form, (previous) => ({ ...previous, [key]: value }));
}

function openForm(edit: boolean): void {
  const snapshot = read(state);
  const chosen = snapshot?.workflow?.inputs;
  const scope = snapshot?.profile ? scopes(snapshot.profile)[0] : emptyInputs.scope;
  set(form, edit && chosen ? { ...chosen } : { ...emptyInputs, scope });
  set(mode, edit ? 'edit' : 'new');
  set(notice, '');
}

function saveForm(): Promise<void> {
  return action(async () => {
    const workspace = read(state)?.workspace;
    if (!workspace) throw new Error('请先打开本机 Git 工作区');
    const updated =
      read(mode) === 'edit'
        ? await plugin.request('workflow.update', { ...target(), inputs: read(form) })
        : await plugin.request('workflow.create', {
            workspaceId: workspace.id,
            inputs: read(form),
          });
    set(state, updated);
    set(mode, 'dashboard');
    set(selection, null);
  });
}

function editBots(): Promise<void> {
  return action(async () => {
    set(mode, 'bots');
    set(picks, read(state)?.bindings ?? {});
    set(roster, await plugin.request('workflow.bots'));
  });
}

function saveBots(): Promise<void> {
  return action(async () => {
    await plugin.request('workflow.bind', { bindings: read(picks) });
    await refresh(read(state)?.workflow?.inputs.id);
    set(mode, 'dashboard');
  });
}

function run(stage?: StageId): Promise<void> {
  return action(async () => {
    set(state, await plugin.request('workflow.run', stage ? { ...target(), stage } : target()));
  });
}

function openFile(path: string): Promise<void> {
  return action(() => plugin.request('workflow.open', { ...target(), path }));
}

function askForDecision(gate: Gate, reopen = false): void {
  set(decision, { gate, reopen, by: '', note: '' });
}

function confirmDecision(): Promise<void> {
  return action(async () => {
    const review = read(decision);
    if (!review) return;
    const input = { ...target(), by: review.by, note: review.note };
    const next =
      review.reopen && review.gate === 'spec-review'
        ? await plugin.request('coordinator.reopen-review', input)
        : review.reopen
          ? await plugin.request('workflow.reopen', { ...input, stage: review.gate as StageId })
          : await plugin.request('workflow.confirm', { ...input, gate: review.gate });
    set(state, next);
    set(decision, null);
  });
}

function MaterialsForm({ editing }: { editing: boolean }) {
  const data = read(form);
  const working = read(busy);
  const profile = read(state)?.profile;
  const choices = profile
    ? scopes(profile).map((id) => ({
        value: id,
        label: profile.targets.find((target) => target.id === id)?.label ?? '全部目标',
      }))
    : [{ value: data.scope, label: data.scope }];
  const sources = [
    { value: 'markdown', label: '粘贴 Markdown' },
    { value: 'file', label: '工作区文档路径' },
    { value: 'url', label: 'PRD 链接' },
  ];
  return (
    <Stack gap="md">
      <Heading level={2}>{editing ? '编辑需求资料' : '新建前端需求'}</Heading>
      <Input
        label="需求编号"
        placeholder="REQ-26-123"
        value={data.id}
        disabled={editing}
        onChange={(value) => field('id', value)}
      />
      <Input label="需求标题" value={data.title} onChange={(value) => field('title', value)} />
      <Select
        label="目标端"
        value={data.scope}
        disabled={editing}
        options={choices}
        onChange={(value) => field('scope', value as Inputs['scope'])}
      />
      <Select
        label="PRD 来源"
        options={sources}
        value={data.prdKind}
        onChange={(value) => field('prdKind', value as Inputs['prdKind'])}
      />
      {data.prdKind === 'markdown' ? (
        <Textarea
          label="PRD Markdown"
          rows={5}
          value={data.prd}
          onChange={(value) => field('prd', value)}
        />
      ) : (
        <Input
          label={data.prdKind === 'file' ? 'PRD 相对路径' : 'PRD 链接'}
          value={data.prd}
          onChange={(value) => field('prd', value)}
        />
      )}
      <Input
        label="PRD 版本"
        placeholder="可选：版本号或确认日期"
        value={data.prdVersion}
        onChange={(value) => field('prdVersion', value)}
      />
      {profile?.mode !== 'clarify' && (
        <Collapsible title="范围与补充资料" defaultOpen={editing}>
          <Stack gap="sm">
            <Select
              label="涉及 UI"
              options={applicability}
              value={data.ui}
              onChange={(value) => field('ui', value as Inputs['ui'])}
            />
            <Input
              label="设计稿、版本或导出包"
              value={data.design}
              onChange={(value) => field('design', value)}
            />
            <Select
              label="涉及 API"
              options={applicability}
              value={data.api}
              onChange={(value) => field('api', value as Inputs['api'])}
            />
            <Input
              label="接口契约与版本"
              value={data.contract}
              onChange={(value) => field('contract', value)}
            />
            <Select
              label="涉及埋点"
              options={applicability}
              value={data.analytics}
              onChange={(value) => field('analytics', value as Inputs['analytics'])}
            />
            <Input
              label="埋点方案与版本"
              value={data.tracking}
              onChange={(value) => field('tracking', value)}
            />

            <Input
              label="已有测试用例"
              value={data.existingCases}
              onChange={(value) => field('existingCases', value)}
            />
          </Stack>
        </Collapsible>
      )}
      <Row gap="sm" wrap>
        <Button icon={editing ? 'check' : 'add'} disabled={working} onPress={saveForm}>
          {editing ? '保存资料' : '创建需求目录'}
        </Button>
        <Button variant="ghost" disabled={working} onPress={() => set(mode, 'dashboard')}>
          返回
        </Button>
      </Row>
    </Stack>
  );
}

function BotBindings() {
  const entries = read(roster);
  const mapping = read(picks);
  const working = read(busy);

  function matchNames() {
    const defaults = { ...mapping };
    for (const role of roleIds) {
      const matches = entries.filter(({ name, paused }) => name === roles[role] && !paused);
      if (matches.length === 1 && !defaults[role]) defaults[role] = matches[0].id;
    }
    set(picks, defaults);
  }

  return (
    <Stack gap="md">
      <Heading level={2}>固定 Bot 绑定</Heading>
      <Text size="sm" muted>
        请先在 Orca Bots 创建或复用角色，再按 ID 绑定。仅澄清只需需求与 Spec Bot。
      </Text>
      {roleIds.map((role) => (
        <Select
          key={role}
          label={roles[role]}
          value={mapping[role] ?? ''}
          options={[
            { value: '', label: '请选择本机 Bot' },
            ...entries.map(({ name, id, paused }) => ({
              label: name + (paused ? ' · 暂停' : ''),
              value: id,
            })),
            ...(mapping[role] && !entries.some(({ id }) => id === mapping[role])
              ? [{ label: '已绑定 Bot 不可达', value: mapping[role]! }]
              : []),
          ]}
          onChange={(value) => update(picks, (previous) => ({ ...previous, [role]: value }))}
        />
      ))}
      <Row wrap gap="sm">
        <Button variant="outline" disabled={working} onPress={matchNames}>
          选择同名 Bot
        </Button>
        <Button icon="check" disabled={working} onPress={saveBots}>
          保存绑定
        </Button>
        <Button variant="ghost" disabled={working} onPress={() => set(mode, 'dashboard')}>
          返回
        </Button>
      </Row>
    </Stack>
  );
}

function Approval({ review }: { review: Decision }) {
  const title =
    review.gate === 'spec-review'
      ? '确认 Spec 与测试用例'
      : review.gate === 'signoff'
        ? '最终签收'
        : workflowStage(read(state)!.workflow!, review.gate).label;
  return (
    <CardBody>
      <Heading level={3}>{review.reopen ? '重开 ' + title : title}</Heading>
      <Input label="确认人" value={review.by} onChange={(by) => set(decision, { ...review, by })} />
      <Textarea
        rows={3}
        label={review.reopen ? '停止证明或复验原因' : '确认结论与出处'}
        value={review.note}
        onChange={(note) => set(decision, { ...review, note })}
      />
      {review.reopen && (
        <Text muted size="xs">
          仍在运行的阶段须先在 Bot 会话确认已结束。
        </Text>
      )}
      <Row gap="sm" wrap>
        <Button
          icon="check"
          disabled={read(busy) || !review.by.trim() || !review.note.trim()}
          onPress={confirmDecision}
        >
          {review.reopen ? '确认重开' : '保存确认'}
        </Button>
        <Button variant="ghost" onPress={() => set(decision, null)}>
          取消
        </Button>
      </Row>
    </CardBody>
  );
}

function CardBody({ children }: { children: Parameters<typeof Stack>[0]['children'] }) {
  return (
    <Box padding="md" radius="md" border background="card">
      <Stack gap="sm">{children}</Stack>
    </Box>
  );
}

function StageDetails({
  entry,
  assigned,
  readiness,
  workflow,
}: {
  entry: StageView;
  assigned: boolean;
  readiness?: DependencyView;
  workflow: Workflow;
}) {
  const step = workflowStage(workflow, entry.id);
  const coordinated = Boolean(workflow.coordination);
  const activeRun = entry.run;
  const report = activeRun?.outcome?.report;
  const files = new Set(activeRun?.outcome?.checks.flatMap((check) => check.files));
  const review = read(decision);
  const path = activeRun ? 'runs/' + entry.id + '/' + activeRun.id + '/' : '';

  return (
    <CardBody>
      <Heading level={3}>{step.label}</Heading>
      <Row gap="sm" wrap>
        <StageBadge status={entry.state} />
        <Text size="sm" muted>
          {entry.id === 'deploy' && coordinated ? '项目 CI 与版本入口' : roles[step.role]}
        </Text>
        {!assigned && entry.state !== 'skipped' && <Badge tone="warning">待绑定 Bot</Badge>}
      </Row>
      <Text size="sm">{step.description}</Text>
      <Text size="sm" muted>
        {entry.reason}
      </Text>
      {readiness && (
        <Collapsible title="Skill 与工具就绪检查">
          <Stack gap="xs">
            {readiness.skills.map(({ id, version }) => (
              <Text key={id} size="xs">{id} · {version ?? '待安装'}</Text>
            ))}
            {!!readiness.tools.length && <Text size="xs">工具 · {readiness.tools.join('、')}</Text>}
            <Text size="sm" muted>{readiness.reason ?? '本阶段依赖已就绪'}</Text>
            {readiness.state === 'needs-probe' && (
              <Button size="sm" disabled={read(busy)} onPress={() => action(async () => {
                set(state, await plugin.request('workflow.skills.prepare', { ...target(), stage: entry.id }));
              })}>
                验证 Bot 能力
              </Button>
            )}
          </Stack>
        </Collapsible>
      )}
      {activeRun?.dependencies && (
        <Collapsible title="本次派单版本">
          <Stack gap="xs">
            <Text size="xs">Bot · {activeRun.botId}</Text>
            {activeRun.dependencies.skills.map(({ id, version, digest }) => (
              <Text key={id} size="xs">{id} · {version} · {digest.slice(0, 12)}</Text>
            ))}
            {activeRun.dependencies.deployment && <Text size="xs">SHA · {activeRun.dependencies.deployment}</Text>}
          </Stack>
        </Collapsible>
      )}
      {!!step.needs.length && (
        <Text muted size="xs">
          前置 · {step.needs.map((id) => workflowStage(workflow, id).label).join('、')}
        </Text>
      )}
      {activeRun?.confirmation && <Text size="sm">已确认 · {activeRun.confirmation.by}</Text>}
      <Row gap="sm" wrap>
        {!coordinated &&
          (entry.state === 'ready' || entry.state === 'blocked' || entry.state === 'failed') && (
            <Button
              size="sm"
              icon="play"
              disabled={!assigned || read(busy) || Boolean(readiness && readiness.state !== 'ready')}
              onPress={() => run(entry.id)}
            >
              {entry.state === 'ready' ? '派发阶段' : '重试阶段'}
            </Button>
          )}
        {entry.state === 'review' && (
          <Button size="sm" icon="check" onPress={() => askForDecision(entry.id)}>
            确认阶段
          </Button>
        )}
        {report && (
          <Button
            size="sm"
            variant="outline"
            icon="file-text"
            onPress={() => openFile(path + report)}
          >
            打开报告
          </Button>
        )}
        {activeRun?.delivery?.chatId && (
          <Button
            size="sm"
            variant="ghost"
            icon="bot"
            onPress={() =>
              action(() =>
                plugin.request('workflow.open-chat', {
                  ...target(),
                  stage: entry.id,
                }),
              )
            }
          >
            Bot 会话
          </Button>
        )}
        {activeRun && entry.state !== 'queued' && (
          <Button
            size="sm"
            variant="ghost"
            icon="refresh"
            onPress={() => askForDecision(entry.id, true)}
          >
            重开阶段
          </Button>
        )}
      </Row>
      {!!files.size && (
        <Collapsible title="证据文件">
          <Stack gap="xs">
            {[...files].map((file) => (
              <Button
                key={file}
                variant="ghost"
                size="sm"
                icon="file"
                onPress={() => openFile(path + file)}
              >
                {file}
              </Button>
            ))}
          </Stack>
        </Collapsible>
      )}
      {review?.gate === entry.id && <Approval review={review} />}
    </CardBody>
  );
}

function Dashboard({ snapshot }: { snapshot: View }) {
  const workflow = snapshot.workflow;
  if (!snapshot.workspace)
    return (
      <EmptyState
        title="打开本机 Git 工作区"
        description="打开已添加到 Orca 的本机 Git 仓库或 worktree。"
        icon="folder"
      />
    );
  if (!workflow)
    return (
      <EmptyState
        title="当前工作区暂无需求"
        description="提交 PRD 和目标端，从自动建档开始。"
        icon="folder"
      >
        <Button icon="add" onPress={() => openForm(false)}>
          新建需求
        </Button>
      </EmptyState>
    );

  const steps = snapshot.stages;
  const live = steps.filter(({ state }) => state !== 'skipped');
  const completed = live.filter(({ state }) => state === 'done').length;
  const ready = live.filter(
    ({ state, id }) =>
      state === 'ready' &&
      (snapshot.dependencies?.[id]
        ? snapshot.dependencies[id]?.state === 'ready'
        : Boolean(snapshot.bindings[workflowStage(workflow, id).role])),
  ).length;
  const working = read(busy);
  const approval = read(decision);
  const specReady = canReview(workflow);
  const signed = completed === live.length && Boolean(workflow.review);
  const selected = read(selection);
  const selectedStage = steps.find(({ id }) => id === selected);
  const plan = workflow.coordination?.plan;
  const clarifyOnly = !plan && workflow.inputs.profile?.mode === 'clarify';
  const graph = {
    entries: steps,
    onSelect: (id: StageId) => {
      set(selection, selected === id ? null : id);
      set(decision, null);
    },
    review: {
      label: workflow.review ? '方案已确认 · ' + workflow.review.by : '实施方案联合审核',
      state: (workflow.review ? 'done' : specReady ? 'review' : 'waiting') as
        | 'done'
        | 'review'
        | 'waiting',
      onPress: workflow.review
        ? undefined
        : () => {
            set(selection, null);
            askForDecision('spec-review');
          },
    },
    signoff: {
      label: workflow.signoff ? '已签收 · 打开交付摘要' : plan ? '测试环境交付审核' : '最终签收',
      state: (workflow.signoff ? 'done' : signed ? 'review' : 'waiting') as
        | 'done'
        | 'review'
        | 'waiting',
      onPress: () => {
        if (workflow.signoff) return void openFile('90-delivery.md');
        set(selection, null);
        askForDecision('signoff');
      },
    },
  };

  return (
    <Stack gap="md">
      <Select
        label="当前需求"
        value={workflow.inputs.id}
        options={snapshot.requirements.map(({ id, title }) => ({
          label: id + ' · ' + title,
          value: id,
        }))}
        onChange={(id) =>
          action(async () => {
            set(selection, null);
            set(decision, null);
            await refresh(id);
          })
        }
      />
      <CardBody>
        <Row justify="between" wrap gap="sm">
          <Text weight="semibold">{workflow.inputs.id}</Text>
          <Badge tone={workflow.signoff ? 'success' : 'accent'}>
            {workflow.signoff ? '已签收' : completed + ' / ' + live.length + ' 完成'}
          </Badge>
        </Row>
        <Heading level={2}>{workflow.inputs.title}</Heading>
        <Progress label="交付进度" value={live.length ? (100 * completed) / live.length : 0} />
        <Row wrap gap="sm">
          {plan ? (
            <>
              <Button icon="play" disabled={working} onPress={() => run()}>
                推进工作流
              </Button>
              {!workflow.review && (
                <Button icon="edit" disabled={working} onPress={() => openCoordination(workflow)}>
                  调整流程与分工
                </Button>
              )}
              {workflow.review && !workflow.signoff && (
                <Button
                  variant="outline"
                  onPress={() => {
                    set(selection, null);
                    askForDecision('spec-review', true);
                  }}
                >
                  重开方案审核
                </Button>
              )}
              {workflow.coordination?.blocker && (
                <Button variant="ghost" onPress={() => openFile('80-owner-review.md')}>
                  审核与待办
                </Button>
              )}
            </>
          ) : (
            <Button icon="play" disabled={!ready || working} onPress={() => run()}>
              {ready ? '运行就绪任务 · ' + ready : '运行就绪任务'}
            </Button>
          )}
          {(!plan || workflow.coordination?.manual) && (
            <Button
              variant="outline"
              icon="edit"
              disabled={working || live.some(({ state }) => activeStates.includes(state))}
              onPress={() => openForm(true)}
            >
              编辑资料
            </Button>
          )}
          <Button size="sm" variant="ghost" disabled={working || live.some(({ state }) => activeStates.includes(state))}
            onPress={() => set(upgrade, !read(upgrade))}>
            应用当前 Skill 与项目配置
          </Button>
          <Button variant="ghost" icon="file-text" onPress={() => openFile('00-task.md')}>
            任务卡
          </Button>
        </Row>
      </CardBody>
      {read(upgrade) && (
        <CardBody>
          <Text size="sm">受版本或配置变更影响的阶段将重新验收，原运行记录可供查阅。</Text>
          <Row gap="sm">
            <Button size="sm" disabled={working} onPress={() => action(async () => {
              set(state, await plugin.request('workflow.skills.upgrade', target()));
              set(upgrade, false);
            })}>应用版本</Button>
            <Button size="sm" variant="ghost" onPress={() => set(upgrade, false)}>取消</Button>
          </Row>
        </CardBody>
      )}
      {plan ? (
        <CoordinatedGraph plan={plan} {...graph} />
      ) : clarifyOnly ? (
        <Button variant="outline" onPress={() => graph.onSelect('clarify')}>
          需求澄清 · {steps[0]?.reason}
        </Button>
      ) : (
        <WorkflowGraph selected={selected} {...graph} />
      )}
      {selectedStage && (
        <StageDetails
          entry={selectedStage}
          workflow={workflow}
          readiness={snapshot.dependencies?.[selectedStage.id]}
          assigned={Boolean(
            plan || snapshot.bindings[workflowStage(workflow, selectedStage.id).role],
          )}
        />
      )}
      {approval && (approval.gate === 'spec-review' || approval.gate === 'signoff') && (
        <Approval review={approval} />
      )}
    </Stack>
  );
}

/** Read the Bot-prepared drafts or open the saved topology for the current requirement. */
function openCoordination(workflow?: Workflow): Promise<void> {
  return action(async () => {
    const { drafts: list } = await plugin.request('coordinator.drafts');
    set(drafts, list);
    const matched = list.find(
      (draft) =>
        draft.id === workflow?.inputs.id && draft.project === workflow?.coordination?.project,
    );
    set(chosenDraft, matched ? matched.project + '/' + matched.id : 'none');
    set(planDraft, workflow?.coordination?.plan ?? null);
    set(planNode, null);
    set(addPhase, 'verify');
    set(roster, await plugin.request('workflow.bots'));
    set(mode, 'coordination');
  });
}

function CoordinationEditor() {
  const candidates = read(drafts);
  const draft = candidates.find((entry) => entry.project + '/' + entry.id === read(chosenDraft));
  const plan = read(planDraft);
  const currentWorkflow = read(state)?.workflow;
  const inWorkspace = Boolean(
    draft?.started &&
    draft.id === currentWorkflow?.inputs.id &&
    draft.workspaceId === read(state)?.workspace?.id,
  );
  const node = plan?.nodes.find((entry) => entry.id === read(planNode));
  let preview: Plan | undefined;
  let validation = '';
  if (plan && draft) {
    try {
      preview = validatePlan(plan, draft.inputs);
    } catch (error) {
      validation = errorMessage(error);
    }
  }
  const modify = (change: Partial<Node>) => {
    if (!plan || !node) return;
    set(planDraft, {
      nodes: plan.nodes.map((entry) => (entry.id === node.id ? { ...entry, ...change } : entry)),
    });
  };
  const split = (value: string) => value.split(/[、,\s]+/).filter(Boolean);
  const save = (start: boolean) =>
    action(async () => {
      if (!draft || !preview) return;
      if (start) {
        await plugin.request('coordinator.start', {
          project: draft.project,
          id: draft.id,
          plan: preview,
        });
        await plugin.request('coordinator.open', { project: draft.project, id: draft.id });
        set(mode, 'dashboard');
        await refresh(draft.id);
      } else {
        set(state, await plugin.request('coordinator.plan', { ...target(), plan: preview }));
      }
      set(mode, 'dashboard');
    });

  return (
    <Stack gap="md">
      <Row justify="between" wrap gap="xs">
        <Heading level={2}>前端需求协调</Heading>
        <Button variant="ghost" onPress={() => set(mode, 'dashboard')}>
          返回
        </Button>
      </Row>
      <Text size="sm" muted>
        把需求链接发给「前端需求协调 Bot」。需要定制时，可在同一条消息中写「先预览」。
      </Text>
      {candidates.length > 0 && (
        <Select
          label="选择需求工作流"
          value={read(chosenDraft)}
          options={[
            { value: 'none', label: '请选择' },
            ...candidates.map((entry) => ({
              value: entry.project + '/' + entry.id,
              label: entry.id + ' · ' + entry.inputs.title,
            })),
          ]}
          onChange={(key) => {
            const next = candidates.find((entry) => entry.project + '/' + entry.id === key);
            set(chosenDraft, key);
            set(planDraft, next?.plan ?? null);
            set(planNode, null);
          }}
        />
      )}
      {draft?.gaps.length ? (
        <Callout tone="warning">
          <Text>{draft.gaps.join('；')}</Text>
        </Callout>
      ) : null}
      {validation && (
        <Callout tone="warning">
          <Text>{validation}</Text>
        </Callout>
      )}
      {preview && (
        <CoordinatedGraph
          plan={preview}
          entries={[]}
          onSelect={(id) => set(planNode, id)}
          review={{ label: '实施方案联合审核', state: 'waiting' }}
          signoff={{ label: '测试环境交付审核', state: 'waiting' }}
        />
      )}
      {plan && (
        <Select
          label="编辑节点"
          value={node?.id ?? 'none'}
          options={[
            { value: 'none', label: '选择节点' },
            ...plan.nodes.map(({ id, label }) => ({ value: id, label: label.trim() || id })),
          ]}
          onChange={(id) => set(planNode, id === 'none' ? null : (id as StageId))}
        />
      )}
      {node && (
        <CardBody>
          <Input label="节点名称" value={node.label} onChange={(label) => modify({ label })} />
          <Row gap="xs" wrap>
            <Button variant="outline" onPress={() => modify({ enabled: !node.enabled })}>
              {node.enabled ? '跳过节点' : '启用节点'}
            </Button>
            <Button variant="outline" onPress={() => modify({ approval: !node.approval })}>
              {node.approval ? '取消额外审核' : '要求额外审核'}
            </Button>
            <Button
              variant="ghost"
              onPress={() => {
                set(planDraft, {
                  nodes: plan!.nodes
                    .filter(({ id }) => id !== node.id)
                    .map((entry) => ({
                      ...entry,
                      needs: entry.needs.filter((id) => id !== node.id),
                    })),
                });
                set(planNode, null);
              }}
            >
              删除节点
            </Button>
          </Row>
          {node.id === 'deploy' ? (
            <Text size="sm">执行者 · 项目测试流水线</Text>
          ) : (
            <Select
              label="执行 Bot"
              value={node.botId ?? 'default'}
              onChange={(botId) => modify({ botId: botId === 'default' ? undefined : botId })}
              options={[
                {
                  value: 'default',
                  label:
                    '默认 · ' + roles[node.role],
                },
                ...read(roster)
                  .filter(({ paused }) => !paused)
                  .map(({ id, name }) => ({ value: id, label: name })),
              ]}
            />
          )}
          <ToggleList
            title="前置依赖"
            options={plan!.nodes
              .filter(({ id }) => id !== node.id)
              .map(({ id, label }) => ({ id, label }))}
            selected={node.needs}
            onClick={(id) =>
              modify({
                needs: node.needs.includes(id as StageId)
                  ? node.needs.filter((key) => key !== id)
                  : [...node.needs, id as StageId],
              })
            }
          />
          <Textarea
            key={'inputs-' + node.id}
            label="所需资料类型（每行一项）"
            rows={2}
            defaultValue={node.input.join('\n')}
            onChange={(value) => modify({ input: split(value) })}
          />
          {draft && (
            <Text size="xs" muted>
              已取得资料 {Object.keys(draft.available).join('、') || '待采集'}
            </Text>
          )}
          {node.phase === 'build' && node.id !== 'integrate' && (
            <Textarea
              key={'paths-' + node.id}
              label="获批写入文件或目录（每行一项）"
              rows={3}
              defaultValue={node.writes.join('\n')}
              onChange={(value) => modify({ writes: split(value) })}
            />
          )}
          {node.id.startsWith('custom-') && (
            <Textarea
              key={'skills-' + node.id}
              label="已登记 Skill ID（每行一项）"
              rows={2}
              defaultValue={node.skills?.join('\n') ?? ''}
              onChange={(value) => modify({ skills: split(value) })}
            />
          )}
          <Input
            label="报告相对路径"
            value={node.output}
            onChange={(output) => modify({ output })}
          />
          <Textarea
            label="通过条件"
            rows={3}
            value={node.pass}
            onChange={(pass) => modify({ pass })}
          />
        </CardBody>
      )}
      <Row gap="xs" wrap>
        {plan && (
          <>
            <Select
              label="新节点阶段"
              value={read(addPhase)}
              onChange={(phase) => set(addPhase, phase as Phase)}
              options={[
                { value: 'plan', label: '资料与方案' },
                { value: 'build', label: '实现与集成' },
                { value: 'verify', label: '测试环境验收' },
              ]}
            />
            <Button
              variant="outline"
              onPress={() => {
                let index = 1;
                while (plan.nodes.some(({ id }) => id === 'custom-regression-' + index)) index++;
                const id = ('custom-regression-' + index) as StageId;
                const phase = read(addPhase);
                const nodes =
                  phase === 'build'
                    ? plan.nodes.map((node) =>
                        node.id === 'integrate' ? { ...node, needs: [...node.needs, id] } : node,
                      )
                    : plan.nodes;
                set(planDraft, {
                  nodes: [
                    ...nodes,
                    {
                      id,
                      label: phase === 'verify' ? '专项回归' : '自定义任务',
                      role: 'qa',
                      phase,
                      needs: phase === 'verify' ? ['deploy'] : [],
                      enabled: true,
                      input: [],
                      output: 'report.md',
                      pass:
                        phase === 'verify'
                          ? '按关联用例运行并记录专项回归。'
                          : '记录执行结果与证据。',
                      writes: [],
                      approval: false,
                    },
                  ],
                });
                set(planNode, id);
              }}
            >
              {read(addPhase) === 'verify' ? '添加专项回归' : '添加节点'}
            </Button>
          </>
        )}
        {draft && !draft.started && (
          <Button disabled={!preview || read(busy)} onPress={() => save(true)}>
            启动已配置流程
          </Button>
        )}
        {inWorkspace && (
          <Button
            disabled={!preview || read(busy) || Boolean(currentWorkflow?.review)}
            onPress={() => save(false)}
          >
            保存流程与分工
          </Button>
        )}
        {draft?.started && !inWorkspace && (
          <Button
            onPress={() =>
              action(async () => {
                await plugin.request('coordinator.open', { project: draft.project, id: draft.id });
                await refresh(draft.id);
                set(mode, 'dashboard');
              })
            }
          >
            打开需求 worktree
          </Button>
        )}
      </Row>
    </Stack>
  );
}

function ToggleList({
  title,
  options,
  selected,
  onClick,
}: {
  title: string;
  options: { id: string; label: string }[];
  selected: string[];
  onClick: (id: string) => void;
}) {
  return (
    <Collapsible title={title + ' · ' + selected.length}>
      <Row wrap gap="xs">
        {options.map(({ id, label }) => (
          <Button
            key={id}
            size="xs"
            variant={selected.includes(id) ? 'solid' : 'outline'}
            onPress={() => onClick(id)}
          >
            {label}
          </Button>
        ))}
      </Row>
    </Collapsible>
  );
}

export default function Panel() {
  const snapshot = read(state);
  const page = read(mode);
  const warning = read(notice) || snapshot?.message;
  const count = Object.keys(snapshot?.bindings ?? {}).length;
  return (
    <Box padding="md">
      <Stack gap="md">
        <Row justify="between" align="center" wrap gap="sm">
          <Heading level={1}>前端交付工作流</Heading>
          <Row gap="xs">
            <Button size="sm" icon="layers" onPress={() => openCoordination()}>
              协调需求
            </Button>
            {snapshot?.workspace && (
              <IconButton icon="add" label="新建需求" onPress={() => openForm(false)} />
            )}
            <IconButton
              icon="refresh"
              label="刷新工作流"
              disabled={read(busy)}
              onPress={() => action(() => refresh(snapshot?.workflow?.inputs.id))}
            />
          </Row>
        </Row>
        <Row justify="between" align="center" wrap gap="sm">
          <Text size="sm" muted truncate>
            {snapshot?.workspace?.displayName ?? '未选择本机 Git 工作区'}
          </Text>
          <Button icon="bot" variant="ghost" size="sm" disabled={read(busy)} onPress={editBots}>
            {'Bot 绑定 ' + count + ' / 5'}
          </Button>
        </Row>
        <Separator />
        {warning && (
          <Callout tone="warning" icon="warning">
            <Text size="sm">{warning}</Text>
          </Callout>
        )}
        {!snapshot && page === 'dashboard' && !warning && <Spinner label="读取当前工作区" />}
        {page === 'coordination' && <CoordinationEditor />}
        {page === 'bots' && <BotBindings />}
        {(page === 'new' || page === 'edit') && <MaterialsForm editing={page === 'edit'} />}
        {page === 'dashboard' && snapshot && <Dashboard snapshot={snapshot} />}
      </Stack>
    </Box>
  );
}
