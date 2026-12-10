import { coversPath, safeProjectPath } from './config';
import {
  roles,
  stages,
  targets,
  type Inputs,
  type Role,
  type StageDefinition,
  type StageId,
} from './model';

export type Phase = 'plan' | 'build' | 'verify';
export type Node = {
  id: StageId;
  label: string;
  role: Role;
  botId?: string;
  phase: Phase;
  needs: StageId[];
  enabled: boolean;
  input: string[];
  output: string;
  pass: string;
  writes: string[];
  approval: boolean;
  skills?: string[];
};

export type Plan = { nodes: Node[] };
export type Coordination = {
  source: string;
  project: string;
  index: string;
  snapshots?: string[];
  materials: Record<string, string>;
  plan: Plan;
  baseCommit?: string;
  revision?: string;
  runtimeCheckedAt?: number;
  deployment?: { key: string; version: string; runUrl: string; at: string };
  repairs?: Record<string, number>;
  repairNotes?: Partial<Record<StageId, string>>;
  blocker?: string;
  manual?: true;
  deploymentConfigMissing?: boolean;
};

const core = [
  'clarify',
  'spec',
  'cases',
  'implement',
  'scripts',
  'integrate',
  'deploy',
  'e2e',
  'regression',
] as const;
const phaseIndex: Record<Phase, number> = { plan: 0, build: 1, verify: 2 };
const ids = /^[a-z][a-z0-9-]{0,39}$/;
const outputPath = /^[\w.-]+(?:\/[\w.-]+)*$/;
const preflight = ['clarify', 'design', 'contract', 'tracking'] as const;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

const requirements = {
  spec: [...preflight],
  cases: [...preflight],
  implement: ['spec', 'cases'],
  'ui-build': ['spec', 'design'],
  scripts: ['cases'],
  integrate: ['implement', 'ui-build', 'scripts'],
  deploy: ['integrate'],
  visual: ['deploy', 'design', 'ui-build'],
  e2e: ['deploy', 'cases', 'scripts'],
  analytics: ['deploy', 'e2e', 'tracking'],
  regression: ['deploy'],
} satisfies Partial<Record<StageId, StageId[]>>;

/** Build the saved default without guessing applicability from a missing document. */
export function defaultPlan(
  inputs: Pick<Inputs, 'ui' | 'api' | 'analytics' | 'profile' | 'analyticsMode'> &
    Partial<Pick<Inputs, 'scope'>>,
): Plan {
  const order = [
    'clarify',
    'design',
    'contract',
    'tracking',
    'spec',
    'cases',
    'implement',
    'ui-build',
    'scripts',
    'integrate',
    'deploy',
    'visual',
    'e2e',
    'analytics',
    'regression',
  ] as const;
  return {
    nodes: order.map((id) => {
      const stage = stages[id];
      return {
        id,
        label: stage.label,
        role:
          id === 'analytics' && inputs.analyticsMode === 'parity' ? 'analytics-parity' : stage.role,
        phase: order.indexOf(id) < 6 ? 'plan' : order.indexOf(id) < 10 ? 'build' : 'verify',
        needs: [...((requirements as Partial<Record<StageId, StageId[]>>)[id] ?? stage.needs)],
        enabled: !stage.applies || inputs[stage.applies] !== 'no',
        input: stage.applies ? [stage.applies] : id === 'clarify' ? ['prd'] : [],
        output: 'report.md',
        pass: stage.description,
        writes: [],
        approval: Boolean(stage.review),
      };
    }),
  };
}

/** Validate the effective DAG and the two mandatory review boundaries. */
export function validatePlan(
  plan: Plan,
  inputs: Pick<Inputs, 'ui' | 'api' | 'analytics' | 'profile' | 'analyticsMode'> &
    Partial<Pick<Inputs, 'scope'>>,
): Plan {
  if (!plan || !Array.isArray(plan.nodes) || plan.nodes.length > 30)
    throw new Error('流程节点无效');
  const baseline = defaultPlan(inputs);
  const defaults = new Map(baseline.nodes.map((node) => [node.id, node]));
  const nodes = new Map<StageId, Node>();
  const ends = targets(inputs.scope ?? 'web', inputs.profile);
  const owners =
    inputs.profile?.targets.filter(({ id }) => ends.includes(id)).flatMap(({ paths }) => paths) ??
    [];
  for (const node of plan.nodes) {
    if (
      !node ||
      typeof node.id !== 'string' ||
      !ids.test(node.id) ||
      nodes.has(node.id) ||
      (!defaults.has(node.id) && !node.id.startsWith('custom-')) ||
      typeof node.label !== 'string' ||
      !node.label.trim() ||
      node.label.length > 100 ||
      !Object.hasOwn(roles, node.role) ||
      !Object.hasOwn(phaseIndex, node.phase) ||
      typeof node.enabled !== 'boolean' ||
      typeof node.approval !== 'boolean' ||
      (node.botId !== undefined && !uuid.test(node.botId)) ||
      !Array.isArray(node.needs) ||
      node.needs.length > 29 ||
      new Set(node.needs).size !== node.needs.length ||
      !Array.isArray(node.input) ||
      node.input.length > 40 ||
      (node.skills !== undefined && (
        !node.id.startsWith('custom-') ||
        !Array.isArray(node.skills) ||
        node.skills.length > 12 ||
        !node.skills.every((id) => typeof id === 'string' && ids.test(id)) ||
        new Set(node.skills).size !== node.skills.length
      )) ||
      !Array.isArray(node.writes) ||
      node.writes.length > 80 ||
      !node.input.every((id) => typeof id === 'string' && ids.test(id)) ||
      !node.writes.every(
        (path) => safeProjectPath(path) && owners.some((owner) => coversPath(owner, path)),
      ) ||
      typeof node.output !== 'string' ||
      !outputPath.test(node.output) ||
      node.output.split('/').some((part) => part.startsWith('.')) ||
      !node.output.endsWith('.md') ||
      typeof node.pass !== 'string' ||
      !node.pass.trim() ||
      node.pass.length > 4000
    )
      throw new Error('节点声明无效');
    if (node.id === 'deploy' && node.botId) throw new Error('发布节点使用项目 CI 配置');
    const base = defaults.get(node.id);
    if (
      base &&
      (node.phase !== base.phase ||
        (base.approval && !node.approval) ||
        base.input.some((input) => !node.input.includes(input)))
    ) {
      throw new Error(node.label + ' 缺少固定阶段或必需输入');
    }
    if ((node.phase !== 'build' || node.id === 'integrate') && node.writes.length) {
      throw new Error(node.label + ' 不允许写业务文件');
    }
    nodes.set(node.id, node);
  }
  const required = [
    ...core,
    ...(inputs.ui === 'no' ? [] : ['design', 'ui-build', 'visual']),
    ...(inputs.api === 'no' ? [] : ['contract']),
    ...(inputs.analytics === 'no' ? [] : ['tracking', 'analytics']),
  ] as StageId[];
  for (const id of required) {
    if (!nodes.get(id)?.enabled) throw new Error('缺少必验节点 ' + id);
  }
  const done = new Set<StageId>();
  const visiting = new Set<StageId>();
  const sorted: Node[] = [];
  function visit(node: Node) {
    if (done.has(node.id)) return;
    if (visiting.has(node.id)) throw new Error('流程存在循环依赖，涉及 ' + node.label);
    visiting.add(node.id);
    for (const id of node.needs) {
      const parent = nodes.get(id);
      if (!parent) throw new Error(node.label + ' 缺少依赖节点 ' + id);
      if (phaseIndex[parent.phase] > phaseIndex[node.phase]) {
        throw new Error(node.label + ' 的前置节点位于后续阶段');
      }
      visit(parent);
    }
    visiting.delete(node.id);
    done.add(node.id);
    sorted.push(node);
  }
  plan.nodes.forEach(visit);
  const ancestors = new Map<StageId, Set<StageId>>();
  for (const node of sorted) {
    const closure = new Set<StageId>();
    for (const id of node.needs) {
      if (!nodes.get(id)?.enabled) continue;
      closure.add(id);
      for (const earlier of ancestors.get(id)!) closure.add(earlier);
    }
    ancestors.set(node.id, closure);
  }
  for (const node of sorted.filter(({ enabled }) => enabled)) {
    const parents = ancestors.get(node.id)!;
    for (const id of (requirements as Partial<Record<StageId, StageId[]>>)[node.id] ?? []) {
      if (nodes.get(id)?.enabled && !parents.has(id))
        throw new Error(node.label + ' 缺少必需产物 ' + id);
    }
    if (
      node.phase === 'build' &&
      node.id !== 'integrate' &&
      !ancestors.get('integrate')!.has(node.id)
    ) {
      throw new Error('集成检查必须依赖 ' + node.label);
    }
    if (node.phase === 'verify' && node.id !== 'deploy' && !parents.has('deploy')) {
      throw new Error(node.label + ' 必须依赖部署版本核验');
    }
  }
  return { nodes: sorted };
}

/** Identical or nested file ownership cannot run in parallel. */
export function overlaps(left: string[], right: string[]): boolean {
  return left.some((a) =>
    right.some((b) => a === b || a.startsWith(b + '/') || b.startsWith(a + '/')),
  );
}

/** Apply configured labels, dependencies and gates to the old stage runner. */
export function configuredStage(plan: Plan, id: StageId): StageDefinition | undefined {
  const node = plan.nodes.find((entry) => entry.id === id);
  if (!node) return;
  const base = stages[id as keyof typeof stages];
  return {
    label: node.label,
    role: node.role,
    description: node.pass,
    applies: base?.applies,
    needs: node.needs,
    ...(node.approval ? { review: true } : {}),
  };
}
