import type { Profile } from './config';
import type { Dependencies, Standards } from './readiness';
import { configuredStage, overlaps, type Coordination } from './plan';

/** Stable Orca Bot roles and the workflow stages they own. */
export const roles = {
  requirement: '需求与 Spec Bot',
  design: '设计与视觉 Bot',
  development: '前端开发 Bot',
  qa: 'QA 与 E2E Bot',
  analytics: '埋点验收 Bot',
  'analytics-parity': '双路埋点对账 Bot',
} as const;

export type Role = keyof typeof roles;
export type Scope = string;
export type Applicability = 'pending' | 'yes' | 'no';

export type Materials = {
  title: string;
  prdKind: 'markdown' | 'file' | 'url';
  prd: string;
  prdVersion: string;
  ui: Applicability;
  api: Applicability;
  analytics: Applicability;
  design: string;
  contract: string;
  tracking: string;
  existingCases: string;
  testUrl: string;
  testVersion: string;
  analyticsProject: string;
};

export type Inputs = Materials & {
  id: string;
  scope: Scope;
  profile?: Profile;
  analyticsMode?: 'single' | 'parity';
  analyticsSecondaryProject?: string;
};

export const emptyInputs: Inputs = {
  id: '',
  title: '',
  scope: 'web',
  prdKind: 'markdown',
  prd: '',
  prdVersion: '',
  ui: 'pending',
  api: 'pending',
  analytics: 'pending',
  design: '',
  contract: '',
  tracking: '',
  existingCases: '',
  testUrl: '',
  testVersion: '',
  analyticsProject: '',
};

export type StageDefinition = {
  label: string;
  role: Role;
  description: string;
  applies?: 'ui' | 'api' | 'analytics';
  needs: StageId[];
  review?: true;
};

export type LegacyStageId =
  | 'clarify'
  | 'design'
  | 'contract'
  | 'tracking'
  | 'spec'
  | 'cases'
  | 'implement'
  | 'visual'
  | 'e2e'
  | 'analytics';
export type StageId =
  | LegacyStageId
  | 'ui-build'
  | 'scripts'
  | 'integrate'
  | 'deploy'
  | 'regression'
  | `custom-${string}`;

/** Dependencies are evaluated against the confirmed scope and each attempt's evidence. */
export const stages: Record<Exclude<StageId, `custom-${string}`>, StageDefinition> = {
  clarify: {
    label: 'PRD 澄清',
    role: 'requirement',
    description: '对照 PRD、源码和旧行为，记录业务规则、验收项和待决策问题。',
    needs: [],
    review: true,
  },
  design: {
    label: '设计基线',
    role: 'design',
    description: '锁定 Frame、版本、端和状态，建立组件、样式与 Token 映射。',
    applies: 'ui',
    needs: [],
  },
  contract: {
    label: '接口契约',
    role: 'development',
    description: '核对接口版本、字段、权限、错误和兼容规则，准备 Mock 场景。',
    applies: 'api',
    needs: [],
    review: true,
  },
  tracking: {
    label: '埋点口径',
    role: 'analytics',
    description: '核对事件、字段、身份、去重规则和测试项目。',
    applies: 'analytics',
    needs: [],
    review: true,
  },
  spec: {
    label: '实施 Spec',
    role: 'requirement',
    description: '汇总已确认的规则与基线，给出实现范围和可追溯验收标准。',
    needs: ['clarify', 'design', 'contract', 'tracking'],
  },
  cases: {
    label: '测试用例',
    role: 'qa',
    description: '从确认后的 PRD 生成用例，覆盖主流程、异常和受影响的旧行为。',
    needs: ['clarify', 'design', 'contract', 'tracking'],
  },
  implement: {
    label: '业务实现与 Mock',
    role: 'development',
    description: '按已评审 Spec 在当前工作区实现，运行定向检查和契约 Mock。',
    needs: ['spec', 'cases'],
  },
  visual: {
    label: '视觉验收',
    role: 'design',
    description: '逐端对比同状态原图和实测截图，核验布局、字体、颜色及样式映射。',
    applies: 'ui',
    needs: ['implement', 'design'],
    review: true,
  },
  e2e: {
    label: '真实联调与 E2E',
    role: 'qa',
    description: '按评审用例执行 Mock 和指定测试环境的真实联调，逐条记录断言。',
    needs: ['implement', 'cases'],
  },
  analytics: {
    label: '埋点验收',
    role: 'analytics',
    description: '在指定测试项目关联浏览器实包与入库明细。',
    applies: 'analytics',
    needs: ['implement', 'tracking'],
  },
  'ui-build': {
    label: 'UI 实现',
    role: 'design',
    applies: 'ui',
    needs: [],
    description: '按批准的 Frame、组件和 Token 实现 UI，记录样式和设计差异。',
  },
  scripts: {
    label: 'E2E 脚本',
    role: 'qa',
    needs: [],
    description: '用仓库现有工具将获批用例实现为可执行脚本，并本地验证。',
  },
  integrate: {
    label: '集成与静态检查',
    role: 'development',
    needs: [],
    description: '核对实际文件范围，运行目标端检查并在需求分支生成待部署提交。',
  },
  deploy: {
    label: 'CI 发布与版本核验',
    role: 'development',
    needs: [],
    description: '使用项目配置的测试流水线，核对各端实际运行提交。',
  },
  regression: {
    label: '整体回归',
    role: 'qa',
    needs: [],
    description: '复用项目测试入口，执行目标端现有回归与已审批的验收矩阵。',
  },
};

/** Keep older records on their original graph. */
export const stageIds: LegacyStageId[] = [
  'clarify',
  'design',
  'contract',
  'tracking',
  'spec',
  'cases',
  'implement',
  'visual',
  'e2e',
  'analytics',
];

/** Resolve the exact node configuration stored with this requirement. */
export function workflowStage(workflow: Workflow, id: StageId): StageDefinition {
  const stage = workflow.coordination
    ? configuredStage(workflow.coordination.plan, id)
    : stages[id as keyof typeof stages];
  if (!stage) throw new Error('需求流程节点不存在 ' + id);
  return stage;
}

export function workflowIds(workflow: Workflow): StageId[] {
  if (workflow.inputs.profile?.mode === 'clarify' && !workflow.coordination) return ['clarify'];
  return workflow.coordination?.plan.nodes.map(({ id }) => id) ?? stageIds;
}
export const roleIds = Object.keys(roles) as Role[];

export type Bot = {
  id: string;
  name: string;
  paused: boolean;
  agent: string;
};

export type Binding = Partial<Record<Role, string>>;
export type Confirmation = { by: string; note: string; at: string };

export type CheckKind =
  | 'static'
  | 'mock'
  | 'design-baseline'
  | 'tracking-baseline'
  | 'visual'
  | 'e2e'
  | 'api-integration'
  | 'analytics-browser'
  | 'analytics-ingestion'
  | 'analytics-secondary-ingestion'
  | 'analytics-parity'
  | 'deployment'
  | 'regression';

export type Check = {
  kind: CheckKind;
  target: string;
  environment: 'design' | 'local' | 'mock' | 'test';
  version: string;
  files: string[];
  status: 'passed' | 'failed' | 'review';
  details: string;
};

export type Outcome = {
  schemaVersion: 1;
  runId: string;
  stage: StageId;
  status: 'passed' | 'failed' | 'blocked';
  summary: string;
  report: string;
  checks: Check[];
  repair?: { stage: 'implement' | 'ui-build' | 'scripts'; evidence: string };
  capabilityBlocked?: boolean;
};

export type Delivery = {
  state: 'sent' | 'rejected' | 'uncertain';
  messageId?: string;
  chatId?: string;
  requestId?: string;
  error?: string;
};

export type Run = {
  id: string;
  stage: StageId;
  botId: string;
  batch: string;
  startedAt: string;
  delivery?: Delivery;
  outcome?: Outcome;
  confirmation?: Confirmation;
  fingerprint?: string;
  deployCommit?: string;
  dependencies?: Dependencies;
};

export type Workflow = {
  schemaVersion: 2;
  inputs: Inputs;
  createdAt: string;
  revision: number;
  prdDigest: string;
  runs: Partial<Record<StageId, Run>>;
  chats?: Partial<Record<Role, { botId: string; chatId: string }>>;
  review?: Confirmation;
  signoff?: Confirmation;
  stale?: StageId[];
  coordination?: Coordination;
  standards?: Standards;
  capabilityRecheck?: StageId[];
};

export type StageState =
  | 'waiting'
  | 'ready'
  | 'queued'
  | 'running'
  | 'uncertain'
  | 'failed'
  | 'blocked'
  | 'review'
  | 'done'
  | 'skipped';

export type StageView = {
  id: StageId;
  state: StageState;
  reason: string;
  run?: Run;
};

export const activeStates: StageState[] = ['queued', 'running', 'uncertain'];

/** Resolve the archived scope to its concrete verification targets. */
export function targets(scope: Scope, profile?: Profile): string[] {
  if (scope === 'all') return profile?.targets.map(({ id }) => id) ?? [];
  return [scope];
}

/** Snapshot the result and explicit blocks into a panel-friendly status. */
export function stageView(
  workflow: Workflow,
  id: StageId,
  memo?: Map<StageId, StageView>,
): StageView {
  memo ??= new Map();
  const cached = memo.get(id);
  if (cached) return cached;
  const result = stageStatus(workflow, id, memo);
  memo.set(id, result);
  return result;
}

function stageStatus(workflow: Workflow, id: StageId, memo: Map<StageId, StageView>): StageView {
  const { inputs, runs } = workflow;
  const stage = workflowStage(workflow, id);
  const coordination = workflow.coordination;
  const node = coordination?.plan.nodes.find((entry) => entry.id === id);
  if (node && !node.enabled) return { id, state: 'skipped', reason: '本需求配置已跳过' };
  const applies = stage.applies && inputs[stage.applies];
  if (applies === 'no') return { id, state: 'skipped', reason: '需求范围已确认为不适用' };
  if (applies === 'pending') return { id, state: 'waiting', reason: '等待确认是否涉及本环节' };

  if (coordination && node) {
    const missing = node.input.filter(
      (key) => !Object.hasOwn(coordination.materials, key) || !coordination.materials[key],
    );
    if (missing.length)
      return { id, state: 'waiting', reason: '缺少已核验资料 ' + missing.join('、') };
    if (node.phase !== 'plan' && !workflow.review) {
      return { id, state: 'waiting', reason: '等待实施方案联合审核' };
    }
  }
  if (coordination) {
    const waiting = stage.needs.filter((dependency) => {
      const { state } = stageView(workflow, dependency, memo);
      return state !== 'done' && state !== 'skipped';
    });
    if (waiting.length) {
      return {
        id,
        state: 'waiting',
        reason: '等待 ' + waiting.map((key) => workflowStage(workflow, key).label).join('、'),
      };
    }
  }
  const run = runs[id];
  if (run && !run.outcome) {
    const delivery = run.delivery;
    if (delivery?.state === 'rejected') {
      return { id, run, state: 'failed', reason: delivery.error ?? 'Orca 拒绝派单' };
    }
    if (delivery?.state === 'uncertain') {
      return { id, run, state: 'uncertain', reason: delivery.error ?? '等待核对派单回执' };
    }
    return delivery?.state === 'sent'
      ? { id, run, state: 'running', reason: '已派单，等待本次运行的产物' }
      : { id, run, state: 'queued', reason: '等待调度终端回执' };
  }
  if (run?.outcome) {
    const { status, summary } = run.outcome;
    if (status !== 'passed') return { id, run, state: status, reason: summary };
    if ((stage.review || run.outcome.checks.some(({ status }) => status === 'review')) && !run.confirmation)
      return { id, run, state: 'review', reason: summary };
    return { id, run, state: 'done', reason: summary };
  }

  if (!coordination) {
    const dependencies = workflow.standards && id === 'analytics' ? [...stage.needs, 'e2e' as const] : stage.needs;
    const waiting = dependencies.filter((dependency) => {
      const { state } = stageView(workflow, dependency, memo);
      return state !== 'done' && state !== 'skipped';
    });
    if (waiting.length) {
      return {
        id,
        state: 'waiting',
        reason: '等待 ' + waiting.map((key) => workflowStage(workflow, key).label).join('、'),
      };
    }
  }
  if (id === 'deploy' && coordination?.deploymentConfigMissing) {
    return { id, state: 'blocked', reason: '缺少测试 CI、测试环境或目标运行版本配置' };
  }
  const reason =
    (id === 'design' && !inputs.design && '请补充设计稿、版本或完整导出包') ||
    (id === 'contract' && !inputs.contract && '请补充已提供的 API 契约来源') ||
    (id === 'tracking' && !inputs.tracking && '请补充埋点事件方案') ||
    (id === 'implement' && !workflow.review && '等待 Spec 与用例联合评审') ||
    ((id === 'e2e' ||
      id === 'analytics' ||
      ((coordination || workflow.standards) && ['visual', 'regression'].includes(id))) &&
      (!inputs.testUrl || !inputs.testVersion) &&
      '请补充测试环境及部署版本') ||
    (id === 'analytics' &&
      (!inputs.analyticsProject ||
        (inputs.analyticsMode === 'parity' && !inputs.analyticsSecondaryProject)) &&
      '请指定埋点测试数据源');

  return reason
    ? { id, state: 'waiting', reason }
    : {
        id,
        state: 'ready',
        reason: workflow.stale?.includes(id) ? '输入或上游证据已更新，等待重验' : '前置条件已满足',
      };
}

/** Include downstream stages whose accepted inputs depend on a changed stage. */
export function descendants(changed: StageId[], workflow?: Workflow): StageId[] {
  const affected = new Set(changed);
  for (const id of workflow ? workflowIds(workflow) : stageIds) {
    const stage = workflow ? workflowStage(workflow, id) : stages[id as LegacyStageId];
    if (stage.needs.some((dependency) => affected.has(dependency))) affected.add(id);
  }
  return [...affected];
}

/** Discard stale acceptance while preserving older run files and chats. */
export function invalidate(workflow: Workflow, changed: StageId[]): void {
  const affected = descendants(changed, workflow);
  const stale = new Set(workflow.stale);
  for (const id of affected) {
    if (workflow.runs[id]) stale.add(id);
    delete workflow.runs[id];
  }
  if (
    affected.includes('spec') ||
    affected.includes('cases') ||
    workflow.coordination?.plan.nodes.some(
      (node) => node.phase === 'plan' && affected.includes(node.id),
    )
  ) {
    delete workflow.review;
    if (workflow.coordination) {
      affected.push('deploy');
      workflow.coordination.plan.nodes
        .filter(({ phase }) => phase !== 'plan')
        .forEach(({ id }) => {
          if (workflow.runs[id]) stale.add(id);
          delete workflow.runs[id];
        });
    }
  }
  if (workflow.coordination && affected.includes('integrate'))
    delete workflow.coordination.revision;
  if (workflow.coordination && affected.includes('deploy')) {
    delete workflow.coordination.deployment;
    delete workflow.coordination.deploymentConfigMissing;
    workflow.inputs.testVersion = '';
  }
  workflow.stale = [...stale];
  if (affected.length) delete workflow.signoff;
}

/** Find the smallest set of stages that must be invalidated by edited inputs. */
export function changedStages(before: Inputs, after: Inputs): StageId[] {
  if (
    before.prd !== after.prd ||
    before.prdVersion !== after.prdVersion ||
    before.prdKind !== after.prdKind ||
    before.title !== after.title
  )
    return ['clarify'];
  const changed: StageId[] = [];
  if (before.design !== after.design || before.ui !== after.ui) changed.push('design');
  if (before.contract !== after.contract || before.api !== after.api) changed.push('contract');
  if (before.tracking !== after.tracking || before.analytics !== after.analytics)
    changed.push('tracking');
  if (before.existingCases !== after.existingCases) changed.push('cases');
  if (before.testUrl !== after.testUrl || before.testVersion !== after.testVersion) {
    changed.push('e2e', 'analytics');
  }
  if (
    before.analyticsProject !== after.analyticsProject ||
    before.analyticsMode !== after.analyticsMode ||
    before.analyticsSecondaryProject !== after.analyticsSecondaryProject
  )
    changed.push('analytics');
  return changed;
}

/** Keep a single business-code writer and isolate verification that shares a deployment. */
export function canRun(
  proposed: LegacyStageId,
  testUrl: string,
  active: { id: LegacyStageId; testUrl: string }[],
): boolean {
  if (active.length >= 3) return false;
  if (proposed === 'implement') return active.length === 0;
  if (active.some(({ id }) => id === 'implement' || stages[id].role === stages[proposed].role)) {
    return false;
  }
  if (proposed === 'e2e' || proposed === 'analytics') {
    return !active.some(
      ({ id, testUrl: target }) => (id === 'e2e' || id === 'analytics') && target === testUrl,
    );
  }
  return true;
}

export function canSignOff(workflow: Workflow): boolean {
  return (
    Boolean(workflow.review) &&
    workflowIds(workflow).every((id) => {
      const { state } = stageView(workflow, id);
      return state === 'done' || state === 'skipped';
    })
  );
}

/** Require completed preflight evidence and file ownership before the joint review. */
export function canReview(workflow: Workflow): boolean {
  if (workflow.inputs.profile?.mode === 'clarify' && !workflow.coordination) return false;
  const plan = workflow.coordination?.plan;
  if (!plan)
    return ['spec', 'cases'].every((id) => stageView(workflow, id as StageId).state === 'done');
  return (
    plan.nodes
      .filter(({ phase, enabled }) => phase === 'plan' && enabled)
      .every(({ id }) => stageView(workflow, id).state === 'done') &&
    plan.nodes
      .filter(({ id, enabled }) => enabled && ['implement', 'ui-build', 'scripts'].includes(id))
      .every(({ writes }) => writes.length > 0)
  );
}

/** Serialize unknown writers, shared deployment and shared QA data. */
export function canRunNode(workflow: Workflow, id: StageId, active: StageId[]): boolean {
  if (active.length >= 3) return false;
  const plan = workflow.coordination!.plan.nodes;
  const node = plan.find((item) => item.id === id)!;
  const test = node.phase === 'verify';
  return active.every((other) => {
    const prior = plan.find((item) => item.id === other)!;
    return (
      prior.role !== node.role &&
      !overlaps(node.writes, prior.writes) &&
      !(test && prior.phase === 'verify') &&
      ![node.id, prior.id].some((value) => value === 'integrate' || value === 'deploy')
    );
  });
}
