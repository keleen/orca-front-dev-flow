import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rmdir,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';

import { promisify } from 'node:util';
import { StageEvidenceError, verifyStageEvidence } from './stage-evidence';

import {
  configPath,
  defaultProfile,
  parseProfile,
  scopes,
  targetPattern,
  type Profile,
} from './config';
import { validatePlan } from './plan';

import {
  emptyInputs,
  workflowIds,
  targets,
  type Check,
  type CheckKind,
  type Inputs,
  type Outcome,
  type Run,
  type Scope,
  type Workflow,
} from './model';

const exec = promisify(execFile);
const idPattern = /^[A-Z0-9][A-Z0-9_-]{0,59}$/;
const uuidPattern = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const maxDocumentBytes = 2 * 1024 * 1024;
const pngSignature = '89504e470d0a1a0a';

/** Refuse both traversal and symlink redirects on all workspace-relative accesses. */
export async function inside(root: string, name: string): Promise<string> {
  const segments = name.split('/');
  if (
    !name ||
    isAbsolute(name) ||
    name.includes('\\') ||
    segments.some((part) => !part || part === '.' || part === '..' || /[\x00-\x1f]/.test(part))
  ) {
    throw new Error('只接受工作区内的相对路径');
  }

  let checked = root;
  for (const part of segments) {
    checked = resolve(checked, part);
    const stat = await lstat(checked).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (stat?.isSymbolicLink()) throw new Error('资料和产物路径不能经过符号链接');
  }
  if (!checked.startsWith(root + sep)) throw new Error('路径超出当前工作区');
  return checked;
}

export async function textFile(path: string, byteLimit = maxDocumentBytes): Promise<string> {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.size > byteLimit) throw new Error('文件不是可读的小型文档');
  return readFile(path, 'utf8');
}

export async function readJson<T>(path: string, byteLimit = maxDocumentBytes): Promise<T | undefined> {
  try {
    return JSON.parse(await textFile(path, byteLimit)) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** Write a durable record in the same directory before replacing the previous revision. */
export async function writeJson(path: string, value: unknown): Promise<void> {
  const temp = resolve(dirname(path), '.' + randomUUID() + '.tmp');
  await writeFile(temp, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  try {
    await rename(temp, path);
  } finally {
    await unlink(temp).catch(() => {});
  }
}

export function requirementDir(scope: Scope, id: string, profile?: Profile): string {
  if (
    !idPattern.test(id) ||
    !targetPattern.test(scope) ||
    (profile && !scopes(profile).includes(scope))
  ) {
    throw new Error('需求编号或目标端无效');
  }
  return (profile?.archive ?? defaultProfile.archive) + '/' + id;
}

export async function readProfile(root: string): Promise<Profile> {
  return parseProfile(await readJson<unknown>(await inside(root, configPath)));
}

export function attemptDir(inputs: Inputs, run: Run): string {
  if (!uuidPattern.test(run.id) || !/^[a-z][a-z0-9-]{0,39}$/.test(run.stage)) {
    throw new Error('运行编号或阶段无效');
  }
  return (
    requirementDir(inputs.scope, inputs.id, inputs.profile) + '/runs/' + run.stage + '/' + run.id
  );
}

export function queueDir(batch: string): string {
  if (!uuidPattern.test(batch)) throw new Error('派单批次编号无效');
  return 'test-results/orca-frontend-workflow/' + batch;
}

export function validateInputs(value: unknown, profile?: Profile): Inputs {
  if (!value || typeof value !== 'object') throw new Error('缺少表单资料');
  const raw = value as Record<string, unknown>;
  const inputs = {
    ...emptyInputs,
    ...Object.fromEntries(
      Object.keys(emptyInputs).map((key) => {
        const field = raw[key] ?? emptyInputs[key as keyof typeof emptyInputs];
        const limit = key === 'prd' ? 60_000 : key === 'title' ? 120 : 3000;
        if (typeof field !== 'string' || field.trim().length > limit || field.includes('\u0000')) {
          throw new Error('请检查字段长度和内容：' + key);
        }
        return [key, field.trim()];
      }),
    ),
  };

  inputs.id = inputs.id.toUpperCase();
  if (profile) inputs.profile = profile;
  if (!inputs.prdVersion) inputs.prdVersion = '未提供';
  requirementDir(inputs.scope, inputs.id, inputs.profile);
  if (!inputs.title || /[\r\n]/.test(inputs.title) || !inputs.prd) {
    throw new Error('请填写单行标题和需求描述或资料来源');
  }
  if (!['markdown', 'file', 'url'].includes(inputs.prdKind)) throw new Error('PRD 来源无效');
  if (inputs.prdKind === 'file' && !/\.(md|markdown)$/i.test(inputs.prd)) {
    throw new Error('请选择工作区内的 Markdown PRD');
  }
  for (const key of ['ui', 'api', 'analytics'] as const) {
    if (!['pending', 'yes', 'no'].includes(inputs[key])) throw new Error('业务范围选项无效');
  }
  if (inputs.prdKind === 'url') validateUrl(inputs.prd, 'PRD');
  if (inputs.testUrl) validateUrl(inputs.testUrl, '测试环境');
  return inputs;
}

function validateUrl(value: string, label: string): void {
  const url = URL.canParse(value) ? new URL(value) : null;
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error(label + '必须是无内嵌凭据的 HTTP(S) 链接');
  }
}

function digest(source: string): string {
  return createHash('sha256').update(source).digest('hex');
}

export async function prdDigest(root: string, inputs: Inputs): Promise<string> {
  const content =
    inputs.prdKind === 'file' ? await textFile(await inside(root, inputs.prd)) : inputs.prd;
  if (!content.trim()) throw new Error('PRD 文档为空');
  return digest(content);
}

/** Keep pasted requirements as source documents, with all other values listed as references. */
export function taskCard(inputs: Inputs, createdAt: string): string {
  const fields: [string, string][] = [
    ['目标端', targets(inputs.scope, inputs.profile).join(' / ').toUpperCase()],
    ['建档时间', createdAt],
    ['PRD 版本', inputs.prdVersion],
    ['PRD 来源', inputs.prdKind === 'markdown' ? '下方原文' : inputs.prd],
    ['设计来源', inputs.design],
    ['接口契约', inputs.contract],
    ['埋点事件方案', inputs.tracking],
    ['已有用例', inputs.existingCases],
    ['测试环境', inputs.testUrl],
    ['部署版本', inputs.testVersion],
    ['埋点测试数据源', inputs.analyticsProject],
    ['第二测试数据源', inputs.analyticsSecondaryProject ?? ''],
  ];
  const format = (value: string) =>
    value
      .split('\n')
      .map((line) => '    ' + line)
      .join('\n');
  return (
    '# ' +
    inputs.id +
    ' ' +
    inputs.title +
    '\n\n' +
    fields
      .map(([label, value]) => '### ' + label + '\n\n' + format(value || '待提供'))
      .join('\n\n') +
    (inputs.prdKind === 'markdown' ? '\n\n## PRD 原文\n\n' + format(inputs.prd) : '') +
    '\n'
  );
}

/** Only owned workflow directories are considered existing records. */
export async function listWorkflows(root: string, profile: Profile): Promise<Workflow[]> {
  const entries = await readdir(await inside(root, profile.archive), { withFileTypes: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    },
  );
  const workflows: Workflow[] = [];
  for (const entry of entries.filter((item) => item.isDirectory() && idPattern.test(item.name))) {
    const record = await loadWorkflow(root, undefined, entry.name, profile);
    if (record) workflows.push(record);
  }
  return workflows.sort((left, right) => right.createdAt.localeCompare(left.createdAt));
}

export async function loadWorkflow(
  root: string,
  scope: Scope | undefined,
  id: string,
  profile?: Profile,
) {
  const dir = requirementDir(scope ?? (profile ? scopes(profile)[0] : 'web'), id, profile);
  const record = await readJson<Workflow>(await inside(root, dir + '/workflow.json'));
  if (!record || Number(record.schemaVersion) === 1) return undefined;
  if (
    record.schemaVersion !== 2 ||
    record.inputs?.id !== id ||
    (scope && record.inputs.scope !== scope) ||
    !record.runs ||
    !Number.isSafeInteger(record.revision) ||
    typeof record.createdAt !== 'string'
  ) {
    throw new Error('需求流程记录无法读取：' + id);
  }
  if (record.inputs.profile) {
    record.inputs.profile = parseProfile(record.inputs.profile);
    if (record.inputs.profile.archive !== (profile?.archive ?? defaultProfile.archive))
      throw new Error('需求流程归档目录不一致：' + id);
    requirementDir(record.inputs.scope, id, record.inputs.profile);
  }
  if (record.coordination) {
    record.coordination.plan = validatePlan(record.coordination.plan, record.inputs);
  }
  const allowed = new Set<Run['stage']>(workflowIds(record));
  for (const [key, run] of Object.entries(record.runs)) {
    if (
      !allowed.has(key as Run['stage']) ||
      run?.stage !== key ||
      !uuidPattern.test(run.id) ||
      !uuidPattern.test(run.batch)
    ) {
      throw new Error('需求运行记录无效：' + id);
    }
  }
  return record;
}

export async function persist(root: string, record: Workflow) {
  const dir = requirementDir(record.inputs.scope, record.inputs.id, record.inputs.profile);
  await writeJson(await inside(root, dir + '/workflow.json'), record);
}

export async function createWorkflow(root: string, inputs: Inputs, standards?: Workflow['standards']): Promise<Workflow> {
  const existing = await loadWorkflow(root, undefined, inputs.id, inputs.profile);
  if (existing) return existing;

  const record: Workflow = {
    schemaVersion: 2,
    inputs,
    createdAt: new Date().toISOString(),
    revision: 1,
    prdDigest: await prdDigest(root, inputs),
    runs: {},
    ...(standards ? { standards } : {}),
  };
  const folder = await inside(root, requirementDir(inputs.scope, inputs.id, inputs.profile));
  await mkdir(dirname(folder), { recursive: true });
  await mkdir(folder);
  const card = resolve(folder, '00-task.md');
  let createdCard = false;
  try {
    await writeFile(card, taskCard(inputs, record.createdAt), { flag: 'wx', mode: 0o600 });
    createdCard = true;
    await persist(root, record);
  } catch (error) {
    if (createdCard) await unlink(card).catch(() => {});
    await rmdir(folder).catch(() => {});
    throw error;
  }
  return record;
}

/** Verify stage outputs were produced for the current attempt and cover both requested ends. */
export async function verifiedOutcome(
  root: string,
  inputs: Inputs,
  run: Run,
  workflow?: Workflow,
): Promise<{ outcome: Outcome; fingerprint: string } | undefined> {
  const dir = attemptDir(inputs, run);
  const path = await inside(root, dir + '/result.json');
  const outcome = await readJson<Outcome>(path);
  if (!outcome) return undefined;
  if (
    outcome.schemaVersion !== 1 ||
    outcome.runId !== run.id ||
    outcome.stage !== run.stage ||
    !['passed', 'failed', 'blocked'].includes(outcome.status) ||
    typeof outcome.summary !== 'string' ||
    !outcome.summary.trim() ||
    outcome.summary.length > 1600 ||
    typeof outcome.report !== 'string' ||
    !Array.isArray(outcome.checks) ||
    outcome.checks.length > (run.dependencies?.evidence === 'visual' ? 240 : 100)
  ) {
    throw new Error('本次产物的编号、阶段或格式不正确');
  }
  if (outcome.capabilityBlocked !== undefined &&
      (outcome.status !== 'blocked' || typeof outcome.capabilityBlocked !== 'boolean')) {
    throw new Error('能力失效必须使用 blocked 回执');
  }
  if (outcome.status !== 'passed') {
    if (outcome.report) await textFile(await inside(root, dir + '/' + outcome.report));
    if (
      outcome.repair &&
      (!workflow?.coordination ||
        outcome.status !== 'failed' ||
        !['implement', 'ui-build', 'scripts'].includes(outcome.repair.stage) ||
        typeof outcome.repair.evidence !== 'string' ||
        !(await textFile(await inside(root, dir + '/' + outcome.repair.evidence))).trim())
    ) {
      throw new Error('自动修复需指明已审批范围内的责任节点和失败证据');
    }
    if (!run.dependencies) {
      outcome.checks = [];
    } else {
      outcome.checks = await retainedDiagnostics(root, dir, outcome, inputs);
    }
    return { outcome, fingerprint: digest(JSON.stringify(outcome)) };
  }
  if (!outcome.report || outcome.report === 'result.json' || !outcome.report.endsWith('.md')) {
    throw new Error('通过的任务须交付可阅读的 Markdown 报告');
  }
  const report = await textFile(await inside(root, dir + '/' + outcome.report));
  if (!report.trim()) throw new Error('产物报告为空');

  if (workflow && run.dependencies) {
    try {
      if (run.dependencies.protocol !== 1 || run.dependencies.workspace !== root ||
          (['visual', 'capture', 'analytics'].includes(run.dependencies.evidence) &&
            run.dependencies.deployment !== inputs.testVersion) ||
          JSON.stringify(run.dependencies.targets) !== JSON.stringify(targets(inputs.scope, inputs.profile))) {
        throw new StageEvidenceError('回执与锁定的工作区、目标端或部署 SHA 不一致');
      }
      await verifyStageEvidence(root, workflow, run, outcome);
    } catch (error) {
      const status = error instanceof StageEvidenceError ? error.status : 'blocked';
      const summary = '结构化证据：' + (error instanceof Error ? error.message : String(error)).slice(0, 400);
      const receipt = {
        ...outcome, status, summary, checks: await retainedDiagnostics(root, dir, outcome, inputs),
        repair: undefined,
      };
      return { outcome: receipt, fingerprint: digest(JSON.stringify([receipt, report])) };
    }
  }

  const files = new Map<string, string>();
  const pngSizes = new Map<string, string>();
  for (const check of outcome.checks) {
    if (
      !check ||
      !targets(inputs.scope, inputs.profile).includes(check.target) ||
      !['design', 'local', 'mock', 'test'].includes(check.environment) ||
      !['passed', 'review', 'failed'].includes(check.status) ||
      typeof check.kind !== 'string' ||
      typeof check.version !== 'string' ||
      !check.version.trim() ||
      typeof check.details !== 'string' ||
      !check.details.trim() ||
      !Array.isArray(check.files) ||
      !check.files.length ||
      check.files.length > 12
    ) {
      throw new Error('验收证据缺少端、环境、版本、结论或文件');
    }
    if (
      check.status === 'failed' ||
      (check.status === 'review' &&
        !(run.stage === 'visual' && check.kind === 'visual' && (!workflow?.coordination || run.dependencies?.evidence === 'visual')))
    ) {
      throw new Error('仍有未通过的验收项');
    }
    if (check.environment === 'test' && check.version !== inputs.testVersion) {
      throw new Error('测试证据与登记的部署版本不一致');
    }
    const screenshots = check.kind === 'visual'
      ? new Set(check.files.filter((file) => run.dependencies?.evidence !== 'visual' || file !== 'visual.json'))
      : null;
    if (
      screenshots &&
      (screenshots.size < 3 ||
        [...screenshots].some((file) => typeof file !== 'string' || !file.endsWith('.png')))
    ) {
      throw new Error('视觉证据须关联独立的设计、实测和差异 PNG');
    }
    for (const file of check.files) {
      if (typeof file !== 'string' || !file || file === 'result.json')
        throw new Error('证据路径无效');
      const screenshot = screenshots?.has(file);
      if (files.has(file) && (!screenshot || pngSizes.has(file))) continue;
      const full = await inside(root, dir + '/' + file);
      const info = await lstat(full);
      if (!info.isFile() || !info.size) throw new Error('验收证据文件不存在或为空');
      files.set(file, info.size + ':' + info.mtimeMs);
      if (screenshot) pngSizes.set(file, await pngSize(full));
    }
    if (screenshots && !run.dependencies && new Set([...screenshots].map((file) => pngSizes.get(file))).size !== 1) {
      throw new Error('同一 Frame 的设计、实测和差异 PNG 尺寸必须一致');
    }
  }

  const required: [CheckKind, Check['environment']][] = [];
  if (run.stage === 'design') required.push(['design-baseline', 'design']);
  if (run.stage === 'implement') {
    required.push(['static', 'local']);
    if (inputs.api === 'yes') required.push(['mock', 'mock']);
  }
  if (run.stage === 'visual')
    required.push(['visual', workflow?.coordination || run.dependencies ? 'test' : 'local']);
  if (run.stage === 'tracking' && run.dependencies) required.push(['tracking-baseline', 'local']);
  if (workflow?.coordination) {
    if (['ui-build', 'scripts', 'integrate'].includes(run.stage))
      required.push(['static', 'local']);
    if (run.stage === 'deploy') required.push(['deployment', 'test']);
    if (run.stage === 'regression') required.push(['regression', 'test']);
    const node = workflow.coordination.plan.nodes.find(({ id }) => id === run.stage)!;
    if (outcome.report !== node.output) throw new Error('报告文件与本节点声明不一致');
    if (run.stage.startsWith('custom-') && node.phase === 'verify') {
      required.push(['regression', 'test']);
    }
  }
  if (run.stage === 'e2e') {
    required.push(['e2e', 'test']);
    if (inputs.api === 'yes') required.push(['e2e', 'mock'], ['api-integration', 'test']);
  }
  if (run.stage === 'analytics') {
    required.push(['analytics-browser', 'test'], ['analytics-ingestion', 'test']);
    if ((workflow?.coordination || run.dependencies) && inputs.analyticsMode === 'parity')
      required.push(['analytics-secondary-ingestion', 'test'], ['analytics-parity', 'test']);
  }

  for (const target of targets(inputs.scope, inputs.profile)) {
    if (run.stage === 'analytics') {
      const proofKinds = [
        'analytics-browser',
        'analytics-ingestion',
        ...(inputs.analyticsMode === 'parity'
          ? ['analytics-secondary-ingestion', 'analytics-parity']
          : []),
      ];
      const matched = outcome.checks.filter(
        (check) =>
          check.target === target &&
          check.environment === 'test' &&
          proofKinds.includes(check.kind),
      );
      const use = new Map<string, Set<string>>();
      for (const item of matched) {
        for (const file of item.files) {
          const kinds = use.get(file) ?? new Set<string>();
          kinds.add(item.kind);
          use.set(file, kinds);
        }
      }
      if (matched.some(({ files }) => !files.some((file) => use.get(file)?.size === 1))) {
        throw new Error('每类埋点检查须有独立证据文件');
      }
    }
    for (const [kind, environment] of required) {
      if (
        !outcome.checks.some(
          (check) =>
            check.kind === kind && check.target === target && check.environment === environment,
        )
      ) {
        throw new Error(
          '缺少 ' + target.toUpperCase() + ' / ' + kind + ' / ' + environment + ' 证据',
        );
      }
    }
  }
  return { outcome, fingerprint: digest(JSON.stringify([outcome, report, [...files]])) };
}

/** Keep available diagnostics on unsuccessful structured receipts for review. */
async function retainedDiagnostics(root: string, directory: string, outcome: Outcome, inputs: Inputs) {
  const checks: Outcome['checks'] = [];
  for (const check of outcome.checks) {
    if (!check || typeof check.kind !== 'string' || typeof check.details !== 'string' ||
        typeof check.version !== 'string' || !['design', 'local', 'mock', 'test'].includes(check.environment) ||
        !['passed', 'review', 'failed'].includes(check.status) ||
        !targets(inputs.scope, inputs.profile).includes(check.target) ||
        !Array.isArray(check.files) || check.files.length > 12) continue;
    const files: string[] = [];
    for (const file of check.files) {
      if (typeof file !== 'string' || !file || file === 'result.json') continue;
      try {
        const candidate = await lstat(await inside(root, directory + '/' + file));
        if (candidate.isFile() && candidate.size) files.push(file);
      } catch {
        // Diagnostics may be absent on a blocked result.
      }
    }
    if (files.length) checks.push({ ...check, files });
  }
  return checks;
}

/** Read the PNG dimensions without loading a potentially large screenshot. */
export async function pngSize(path: string): Promise<string> {
  const file = await open(path, 'r');
  const header = Buffer.alloc(24);
  try {
    const { bytesRead } = await file.read(header, 0, header.length, 0);
    if (
      bytesRead !== header.length ||
      header.subarray(0, 8).toString('hex') !== pngSignature ||
      header.toString('ascii', 12, 16) !== 'IHDR'
    ) {
      throw new Error('证据必须包含有效的 PNG 图像');
    }
    const width = header.readUInt32BE(16);
    const height = header.readUInt32BE(20);
    if (!width || !height) throw new Error('视觉证据尺寸无效');
    return width + '×' + height;
  } finally {
    await file.close();
  }
}

export async function localRoot(rawPath: string): Promise<string> {
  const root = await realpath(rawPath);
  const { stdout } = await exec('git', ['rev-parse', '--show-toplevel'], {
    cwd: root,
    timeout: 5000,
  }).catch(() => {
    throw new Error('请选择本机 Git 工作区');
  });
  if ((await realpath(stdout.trimEnd())) !== root) throw new Error('请选择本机 Git 仓库根目录');
  return root;
}

/** Present portable paths to Orca's editor regardless of the developer's home directory. */
export function workspacePath(root: string, absolute: string): string {
  return relative(root, absolute).split(sep).join('/');
}
