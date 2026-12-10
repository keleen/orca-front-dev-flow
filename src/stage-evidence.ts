import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';

import { attemptDir, inside, pngSize, readJson } from './files';
import { targets, type CheckKind, type Outcome, type Run, type Workflow } from './model';

type Data = Record<string, unknown>;
type Side = 'browser-primary' | 'browser-secondary' | 'primary' | 'secondary';
const measurementKinds = ['layout', 'spacing', 'colors', 'typography', 'tokens'];
const accessibilityKinds = ['keyboard', 'focus', 'name', 'contrast', 'touch-target'];
const sides: Side[] = ['browser-primary', 'browser-secondary', 'primary', 'secondary'];

export class StageEvidenceError extends Error {
  readonly status: 'blocked' | 'failed';

  constructor(message: string, status: 'blocked' | 'failed' = 'blocked') {
    super(message);
    this.status = status;
  }
}

function requireEvidence(condition: unknown, message: string): asserts condition {
  if (!condition) throw new StageEvidenceError(message);
}

function object(value: unknown, label: string): Data {
  requireEvidence(value && typeof value === 'object' && !Array.isArray(value), '证据缺少 ' + label);
  return value as Data;
}

function array(value: unknown, label: string): unknown[] {
  requireEvidence(Array.isArray(value), '证据缺少 ' + label);
  return value;
}

function text(value: unknown, label: string): string {
  requireEvidence(typeof value === 'string' && value.trim() && value.length < 4000, '证据缺少 ' + label);
  return value;
}

function number(value: unknown, label: string): number {
  requireEvidence(typeof value === 'number' && Number.isFinite(value) && value >= 0, '证据数值无效 ' + label);
  return value;
}

function time(value: unknown, label: string): number {
  const raw = text(value, label);
  requireEvidence(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(raw) &&
    Number.isFinite(Date.parse(raw)), '证据需记录 UTC 时间 ' + label);
  return Date.parse(raw);
}

function same(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((item, index) => same(item, right[index]));
  }
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object' ||
      Array.isArray(left) || Array.isArray(right)) return false;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length &&
    keys.every((key) => Object.hasOwn(right, key) && same((left as Data)[key], (right as Data)[key]));
}

function index<T>(items: T[], key: (item: T) => string, label: string): Map<string, T> {
  const values = new Map(items.map((item) => [key(item), item]));
  requireEvidence(values.size === items.length, label + ' 有重复条目');
  return values;
}

async function fileDigest(path: string) {
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  return digest.digest('hex');
}

function attached(outcome: Outcome, kind: CheckKind, target: string, file: string) {
  requireEvidence(outcome.checks.some((check) => check?.target === target &&
    check.kind === kind && check.files?.includes(file)), target + ' 缺少 ' + kind + ' 证据文件 ' + file);
}

async function document(root: string, directory: string, file: string) {
  const value = object(await readJson(await inside(root, directory + '/' + file), 16 * 1024 * 1024), file);
  requireEvidence(value.version === 1, file + ' 的证据协议版本无效');
  return value;
}

type Frame = {
  target: string;
  state: string;
  image: string;
  size: string;
  viewport: Data;
  measurements: Data;
  maxDiffRatio: number;
};

async function baseline(root: string, directory: string, workflow: Workflow, outcome: Outcome, sourceType: string) {
  const data = await document(root, directory, 'design-baseline.json');
  const source = object(data.source, '设计来源');
  requireEvidence(source.kind === sourceType, '设计来源与派单路线不符');
  text(source.reference, '设计来源标识');
  text(source.revision, '设计来源版本');
  if (sourceType === 'figma') {
    text(source.fileKey, 'Figma file key');
    text(source.nodeId, 'Figma node ID');
  }
  if (sourceType === 'export') {
    requireEvidence(/^[a-f0-9]{64}$/.test(text(source.exportDigest, '导出包摘要')), '完整导出包须保留 SHA-256');
    text(source.approval, '同版本导出确认');
  }

  const ends = targets(workflow.inputs.scope, workflow.inputs.profile);
  const frames: Frame[] = [];
  for (const raw of array(data.frames, '设计状态矩阵')) {
    const frame = object(raw, '设计状态');
    const target = text(frame.target, '目标');
    const state = text(frame.state, '状态');
    const image = text(frame.image, '设计原图');
    requireEvidence(ends.includes(target) && image.endsWith('.png'), '设计目标或原图无效');
    attached(outcome, 'design-baseline', target, 'design-baseline.json');
    attached(outcome, 'design-baseline', target, image);
    const width = number(frame.width, 'PNG 宽度');
    const height = number(frame.height, 'PNG 高度');
    const size = await pngSize(await inside(root, directory + '/' + image));
    requireEvidence(size === width + '×' + height, '设计原图与登记尺寸不一致');
    const viewport = object(frame.viewport, '视口');
    for (const name of ['width', 'height', 'dpr']) requireEvidence(number(viewport[name], name) > 0, '视口参数无效');
    const fonts = array(frame.fonts, '字体');
    requireEvidence(fonts.length && fonts.every((entry) => typeof entry === 'string' && entry.trim()), '字体清单为空或无效');
    for (const name of ['resources', 'components']) {
      requireEvidence(array(frame[name], name).every((entry) => typeof entry === 'string' && entry.trim()), '设计清单无效 ' + name);
    }
    text(frame.layout, '布局或标注出处');
    const measurements = object(frame.measurements, '设计实测基准');
    for (const name of measurementKinds) {
      requireEvidence(Object.keys(object(measurements[name], name)).length > 0, '设计基准缺测量项 ' + name);
    }
    const maxDiffRatio = number(frame.maxDiffRatio, '像素差异阈值');
    requireEvidence(maxDiffRatio <= 1, '像素差异阈值须为 0 到 1');
    frames.push({ target, state, image, viewport, measurements, maxDiffRatio, size });
  }
  requireEvidence(ends.every((target) => frames.some((item) => item.target === target)), '设计矩阵缺少已选目标端');
  return index(frames, (item) => JSON.stringify([item.target, item.state]), '设计矩阵');
}

async function visual(root: string, dir: string, workflow: Workflow, run: Run, outcome: Outcome) {
  const design = workflow.runs.design;
  requireEvidence(design?.outcome?.status === 'passed' && design.dependencies, '缺少已核验的设计矩阵');
  const designDir = attemptDir(workflow.inputs, design);
  const expected = await baseline(root, designDir, workflow, design.outcome, design.dependencies.settings.designSource);
  const proof = await document(root, dir, 'visual.json');
  requireEvidence(proof.sha === run.dependencies?.deployment && proof.baselineRunId === design.id, '视觉证据的设计运行或部署版本不一致');
  const states = index(array(proof.frames, '实测状态矩阵').map((row) => object(row, '视觉状态')),
    (row) => JSON.stringify([row.target, row.state]), '实测矩阵');
  requireEvidence(states.size === expected.size, '设计和实测矩阵的状态数量不一致');
  const used = new Set<string>();
  const reviewed = new Set<string>();

  for (const [key, frame] of expected) {
    const row = object(states.get(key), frame.target + ' / ' + frame.state);
    const { target, state, size } = frame;
    attached(outcome, 'visual', target, 'visual.json');
    text(row.browser, '浏览器及版本');
    text(row.fixture, '测试数据');
    requireEvidence(same(frame.viewport, row.viewport) && row.fontsReady === true &&
      typeof row.animationsDisabled === 'boolean', '实测视口、字体或动画信息缺失');
    if (!same(frame.measurements, row.measurements)) {
      throw new StageEvidenceError(target + ' / ' + state + ' 的布局、字体、颜色、间距或 Token 发生差异', 'failed');
    }
    const files = object(row.files, '设计、实测和差异 PNG');
    const verifyImage = async (name: unknown) => {
      const file = text(name, 'PNG 文件');
      requireEvidence(file.endsWith('.png') && !used.has(file), '各状态的图片必须独立');
      used.add(file);
      const path = await inside(root, dir + '/' + file);
      if (await pngSize(path) !== size)
        throw new StageEvidenceError(target + ' / ' + state + ' 的图片尺寸与设计原图不符', 'failed');
      return path;
    };
    const triplet = ['design', 'actual', 'diff'].map((name) => text(files[name], name));
    const checks = outcome.checks.filter((check) => check?.target === target && check.kind === 'visual' &&
      triplet.every((file) => check.files?.includes(file)));
    requireEvidence(checks.length === 1, target + ' / ' + state + ' 需要一条引用该状态三张图片的证据');
    const [designImage] = await Promise.all(triplet.map(verifyImage));
    requireEvidence(await fileDigest(designImage) === await fileDigest(await inside(root, designDir + '/' + frame.image)),
      target + ' / ' + state + ' 引用的设计原图与基线不一致');

    const a11y = object(row.accessibility, '无障碍复核');
    for (const item of accessibilityKinds) {
      const check = object(a11y[item], item);
      text(check.detail, '无障碍检查依据 ' + item);
      if (check.status === 'failed') throw new StageEvidenceError(target + ' / ' + state + ' 无障碍检查失败 ' + item, 'failed');
      requireEvidence(['passed', 'not-applicable'].includes(String(check.status)), '无障碍检查结论无效 ' + item);
    }
    const [width, height] = size.split('×').map(Number);
    const different = number(row.differentPixels, '不同像素数');
    const area = width * height;
    requireEvidence(Number.isSafeInteger(different) && different <= area, '不同像素数超过图片尺寸');
    if (different / area > frame.maxDiffRatio) {
      if (!row.renderingReview) throw new StageEvidenceError(target + ' / ' + state + ' 超出已确认的像素阈值', 'failed');
      const review = object(row.renderingReview, '渲染例外');
      const repeat = text(review.repeat, '同引擎复拍');
      const repeatDiff = text(review.diff, '同引擎差异图');
      requireEvidence(review.differentPixels === 0 && review.browser === row.browser, '渲染例外需提交同引擎零差异复拍');
      text(review.reason, '渲染例外原因');
      for (const image of [repeat, repeatDiff]) {
        attached(outcome, 'visual', target, image);
        await verifyImage(image);
      }
      requireEvidence(checks[0].status === 'review', '存在纯渲染偏差，需提交人工复核');
      reviewed.add(triplet[0]);
    } else {
      requireEvidence(!row.renderingReview && checks[0].status === 'passed', '视觉证据出现未登记的容差');
    }
  }
  requireEvidence(outcome.checks.filter((check) => check?.kind === 'visual' && check.status === 'review')
    .every((check) => check.files?.some((file) => reviewed.has(file))), '渲染复核缺少对应的矩阵条目');
}

type Rule = { event: string; count: number; fields: Map<string, Data> };
type AnalyticsCase = { id: string; expected: Map<string, Rule>; forbidden: string[]; ignored: Map<string, Data> };
type Tracking = { version: string; key: string; cases: Map<string, Map<string, AnalyticsCase>> };
type EventRow = { id: string | null; operation: string; event: string; fields: Data };
type Batch = {
  target: string;
  id: string;
  session: string;
  started: number;
  ended: number;
  rows: Map<Side, EventRow[]>;
};
type Capture = { batches: Map<string, Batch>; version: string };

function analyticsSides(parity: boolean): Side[] {
  return parity ? sides : ['browser-primary', 'primary'];
}

async function tracking(root: string, dir: string, workflow: Workflow, run: Run): Promise<Tracking> {
  const data = await document(root, dir, 'tracking.json');
  const config = run.dependencies?.settings.analytics;
  requireEvidence(config && data.correlationKey === config.key && data.slaSeconds === config.slaSeconds,
    '埋点关联键或 SLA 与登记项目不一致');
  const version = text(data.mappingVersion, '字段映射版本');
  const parity = workflow.inputs.analyticsMode === 'parity';
  const groups = array(data.targets, '规则目标').map((raw) => {
    const group = object(raw, '规则目标');
    const target = text(group.target, '目标');
    const cases = array(group.cases, '用例').map((entry): AnalyticsCase => {
      const item = object(entry, '用例');
      const expected = array(item.expected, '应有事件').map((rawRule): Rule => {
        const rule = object(rawRule, '事件规则');
        const event = text(rule.event, '事件名');
        const count = number(rule.count, '预期触发次数');
        requireEvidence(Number.isSafeInteger(count) && count > 0, '预期事件次数须为正整数');
        const fields = array(rule.fields, '应比字段').map((entry) => object(entry, '字段'));
        const mapped = index(fields, (field) => text(field.field, '字段名'), '字段规则');
        requireEvidence(mapped.has('identity'), event + ' 缺少身份映射');
        for (const field of mapped.values()) {
          requireEvidence(['string', 'number', 'boolean', 'object', 'array', 'null'].includes(String(field.type)), '字段类型无效');
          const paths = object(field.paths, '字段来源路径');
          for (const side of analyticsSides(parity)) text(paths[side], '源字段路径 ' + side);
          if (Object.hasOwn(field, 'expectedValue')) {
            requireEvidence(validateFieldType(field.expectedValue, field), '字段预期值与类型不一致');
          }
        }
        return { event, count, fields: mapped };
      });
      const expectedRules = index(expected, (rule) => rule.event, '预期事件');
      const forbidden = array(item.forbidden, '禁止事件').map((name) => text(name, '禁止事件'));
      requireEvidence(forbidden.every((event) => !expectedRules.has(event)), '同一个用例的应有及禁止事件冲突');
      const ignored = index(array(item.ignored ?? [], '单列 SDK 或传输事件').map((entry) => object(entry, '排除规则')),
        (entry) => text(entry.event, '单列事件名'), '单列事件');
      for (const [event, entry] of ignored) {
        requireEvidence(!expectedRules.has(event) && !forbidden.includes(event) &&
          typeof entry.allowMissingId === 'boolean', '单列事件与验收口径冲突 ' + event);
        text(entry.reason, '单列事件的批准理由');
      }
      return { id: text(item.id, '用例 ID'), expected: expectedRules, forbidden, ignored };
    });
    requireEvidence(cases.some((item) => item.expected.size), target + ' 缺少应有事件和有效样本');
    return { target, cases: index(cases, (item) => item.id, '埋点用例') };
  });
  const ends = targets(workflow.inputs.scope, workflow.inputs.profile);
  requireEvidence(groups.length === ends.length && ends.every((target) => groups.some((group) => group.target === target)),
    '埋点口径未覆盖登记的目标端');
  return { version, key: config.key, cases: new Map(groups.map(({ target, cases }) => [target, cases])) };
}

function validateFieldType(value: unknown, rule: Data) {
  const type = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
  return type === rule.type || (value === null && rule.nullable === true);
}

function eventRows(value: unknown): EventRow[] {
  return array(value, '事件明细').map((raw): EventRow => {
    const row = object(raw, '事件明细');
    const id = row.id === null ? null : text(row.id, '事件关联 ID');
    requireEvidence(id === null || /^[\w.:+-]{1,240}$/.test(id), '事件 ID 含无效字符');
    return { id, operation: text(row.operation, '用例 ID'), event: text(row.event, '事件名'), fields: object(row.fields, '字段值') };
  });
}

function captureVersion(data: Data, run: Run, spec: Tracking) {
  requireEvidence(data.sha === run.dependencies?.deployment && data.mappingVersion === spec.version &&
    data.correlationKey === spec.key, '埋点证据与部署、关联键或映射版本不一致');
}

async function capture(
  root: string, dir: string, workflow: Workflow, run: Run, outcome: Outcome, spec: Tracking,
): Promise<Capture> {
  const data = await document(root, dir, 'capture.json');
  captureVersion(data, run, spec);
  const parity = workflow.inputs.analyticsMode === 'parity';
  requireEvidence(data.keyMode === 'raw' || (run.dependencies?.settings.analytics?.adapter !== 'sensors-guanlu' &&
    data.keyMode === 'stable-redaction'), '采集关联值策略不符合口径');
  const batches = index(array(data.batches, 'QA 采集批次').map((raw): Batch => {
    const batch = object(raw, 'QA 采集批次');
    const target = text(batch.target, '目标');
    const id = text(batch.captureId, '捕获批次');
    const session = text(batch.session, '脱敏会话 ID');
    const started = time(batch.startedAt, '开始监听');
    const ended = time(batch.endedAt, '停止监听');
    const from = time(batch.actionFrom, '开始操作');
    const to = time(batch.actionTo, '结束操作');
    requireEvidence(batch.complete === true && started <= from && from <= to && to <= ended,
      '采集不完整或未覆盖该批次的实际操作窗口');
    const cases = spec.cases.get(target);
    const observed = array(batch.operations, '执行的用例 ID');
    requireEvidence(cases && observed.length === cases.size && [...cases.keys()].every((id) => observed.includes(id)),
      target + ' 的采集未覆盖全部已确认用例');
    attached(outcome, 'e2e', target, 'capture.json');
    const captured = object(batch.browser, '浏览器采集');
    const requested = parity ? ['browser-primary', 'browser-secondary'] as const : ['browser-primary'] as const;
    const rows = new Map<Side, EventRow[]>();
    for (const side of requested) {
      const stream = object(captured[side], '浏览器来源 ' + side);
      text(stream.privateRef, '浏览器受控原件索引');
      const events = eventRows(stream.events);
      requireEvidence(stream.complete === true && number(stream.eventCount, '实际事件数') === events.length &&
        Number.isSafeInteger(number(stream.requestCount, '传输请求数')),
        '浏览器证据截断或事件数不符 ' + side);
      rows.set(side, events);
    }
    return { target, id, session, started, ended, rows };
  }), (batch) => batch.target, 'QA 目标');
  requireEvidence(batches.size === spec.cases.size && [...spec.cases.keys()].every((target) => batches.has(target)),
    '埋点采集未覆盖登记的目标测试端');
  index([...batches.values()], (batch) => batch.id, 'QA 捕获批次编号');
  return { batches, version: data.sha as string };
}

async function reconcile(
  root: string, dir: string, workflow: Workflow, run: Run, outcome: Outcome, spec: Tracking, sample: Capture, e2e: Run,
) {
  const data = await document(root, dir, 'reconciliation.json');
  captureVersion(data, run, spec);
  requireEvidence(data.captureRunId === e2e.id && sample.version === run.dependencies?.deployment, '埋点未使用本次 E2E 原采集');
  const config = run.dependencies?.settings.analytics;
  requireEvidence(config, '缺少锁定的埋点项目配置');
  const parity = workflow.inputs.analyticsMode === 'parity';
  const required = analyticsSides(parity);
  const reports = index(array(data.targets, '逐端对账').map((entry) => object(entry, '对账目标')),
    (entry) => text(entry.target, '对账目标'), '对账目标');
  requireEvidence(reports.size === sample.batches.size, '对账目标数与 E2E 采集不一致');
  const scopes = [workflow.inputs.analyticsProject, workflow.inputs.analyticsSecondaryProject];
  const seen = new Set<string>();
  for (const [target, batch] of sample.batches) {
    const report = object(reports.get(target), '对账目标 ' + target);
    requireEvidence(report.captureId === batch.id && report.session === batch.session,
      '对账批次或会话与 E2E 原采集不一致');
    attached(outcome, 'analytics-browser', target, 'reconciliation.json');
    const rows = new Map(batch.rows);
    const proof = object(report.sources, '独立来源证据');
    const loadSource = async (label: string, kind: CheckKind) => {
      const name = text(proof[label], label);
      requireEvidence(!seen.has(name) && name !== 'reconciliation.json', '对账须提供各来源独立证据');
      seen.add(name);
      attached(outcome, kind, target, name);
      const value = await document(root, dir, name);
      captureVersion(value, run, spec);
      requireEvidence(value.target === target && value.captureId === batch.id && value.session === batch.session,
        '来源证据的目标、批次或会话不一致 ' + label);
      return value;
    };
    const browser = await loadSource('browser', 'analytics-browser');
    const evidenceTotals = object(browser.eventCounts, '浏览器各链路事件数');
    for (const [side, events] of batch.rows) requireEvidence(evidenceTotals[side] === events.length, '浏览器摘要与 QA 实包条数不一致');

    for (const [position, label] of (parity ? ['primary', 'secondary'] as const : ['primary'] as const).entries()) {
      const query = await loadSource(label, label === 'primary' ? 'analytics-ingestion' : 'analytics-secondary-ingestion');
      const registered = label === 'primary' ? config.primary : config.secondary;
      requireEvidence(registered && text(query.alias, '测试项目别名') === scopes[position] &&
        query.dataset === registered.dataset && query.timeField === registered.timeField &&
        query.timeUnit === registered.timeUnit && query.timezone === registered.timezone &&
        same(query.filter, registered.filter), '入库证据的测试项目、库表或查询过滤不一致 ' + label);
      const from = time(query.from, '查询开始');
      const to = time(query.to, '查询结束');
      const queried = time(query.queriedAt, '查询时间');
      requireEvidence(query.complete === true && query.truncated === false && query.includesSessionExtras === true,
        '查询结果不完整或未覆盖会话额外事件 ' + label);
      requireEvidence(from <= batch.started && to >= batch.ended && to <= queried && queried <= Date.now() + 60_000 &&
        queried >= batch.ended + config.slaSeconds * 1000,
        '查询时间窗未完整覆盖采集和入库 SLA ' + label);
      const events = eventRows(query.events);
      requireEvidence(query.eventCount === events.length, '查询事件数与明细不一致 ' + label);
      rows.set(label, events);
    }

    const scenarios = spec.cases.get(target)!;
    const grouped = new Map<string, Map<Side, EventRow[]>>();
    const fail = (message: string): never => { throw new StageEvidenceError(target + ' · ' + message, 'failed'); };
    const ignoredCounts: Record<string, number> = Object.fromEntries(required.map((side) => [side, 0]));
    for (const side of required) {
      for (const row of rows.get(side) ?? []) {
        const excluded = scenarios.get(row.operation)?.ignored.get(row.event);
        if (excluded && (row.id !== null || excluded.allowMissingId === true)) {
          ignoredCounts[side]++;
          continue;
        }
        const id = row.id ?? fail(row.operation + ' / ' + row.event + ' 在 ' + side + ' 缺少关联 ID');
        const group = grouped.get(id) ?? new Map<Side, EventRow[]>();
        const bySource = group.get(side) ?? [];
        bySource.push(row);
        group.set(side, bySource);
        grouped.set(id, group);
      }
    }
    const actual = new Map<string, number>();
    const recomputed: { id: string; operation: string; event: string; counts: Record<string, number> }[] = [];
    requireEvidence(same(report.ignoredCounts, ignoredCounts), '单列事件计数与实际明细不一致');
    for (const [id, group] of grouped) {
      const first = [...group.values()][0][0];
      const counts = Object.fromEntries(required.map((side) => [side, group.get(side)?.length ?? 0]));
      const scenario = scenarios.get(first.operation);
      const rule = scenario?.expected.get(first.event);
      if (!rule || scenario?.forbidden.includes(first.event)) fail(first.operation + ' 出现未预期事件 ' + first.event);
      const eventRule = rule!;
      const normalized = new Map<string, unknown>();
      for (const side of required) {
        const count = counts[side];
        if (count < 1 || (count !== 1 && !(config.allowBrowserRetries && side.startsWith('browser-'))))
          fail(id + ' 在 ' + side + ' 的事件数量为 ' + count);
        for (const row of group.get(side)!) {
          if (row.event !== first.event || row.operation !== first.operation) fail(id + ' 的用例或事件名不一致');
          for (const [field, rule] of eventRule.fields) {
            const cell = row.fields[field];
            const path = object(rule.paths, '字段映射路径')[side];
            if (!cell || typeof cell !== 'object' || (cell as Data).path !== path || !Object.hasOwn(cell, 'value'))
              fail(id + ' 在 ' + side + ' 缺少已声明字段 ' + field + ' (' + path + ')');
            const value = (cell as Data).value;
            if (!validateFieldType(value, rule) || (Object.hasOwn(rule, 'expectedValue') && !same(value, rule.expectedValue)) ||
              (normalized.has(field) && !same(value, normalized.get(field))))
              fail(id + ' 在 ' + side + ' 的字段或身份不一致 ' + field + ' (' + path + ')');
            normalized.set(field, value);
          }
        }
      }
      const key = JSON.stringify([first.operation, first.event]);
      actual.set(key, (actual.get(key) ?? 0) + 1);
      recomputed.push({ id, operation: first.operation, event: first.event, counts });
    }
    for (const [operation, scenario] of scenarios) {
      for (const [event, rule] of scenario.expected) {
        const count = actual.get(JSON.stringify([operation, event])) ?? 0;
        if (count !== rule.count) fail(operation + ' / ' + event + ' 的实际关联事件数 ' + count + '，预期 ' + rule.count);
      }
    }
    if (parity) {
      const differences = await loadSource('parity', 'analytics-parity');
      const table = index(array(differences.rows, '四端差异表').map((entry) => object(entry, '四端差异')),
        (entry) => text(entry.id, '差异表关联 ID'), '差异表关联 ID');
      requireEvidence(table.size === recomputed.length && recomputed.every((entry) => {
        const row = table.get(entry.id);
        return row?.status === 'passed' && row.operation === entry.operation && row.event === entry.event &&
          same(row.counts, entry.counts) && Array.isArray(row.differences) && row.differences.length === 0;
      }), '四端差异表与逐条复算结果不一致');
    }
  }
}

/** Reread upstream artifacts for the frozen run, including the same QA operation batch. */
export async function verifyStageEvidence(root: string, workflow: Workflow, run: Run, outcome: Outcome) {
  const snapshot = run.dependencies;
  if (!snapshot || snapshot.evidence === 'standard') return;
  const directory = attemptDir(workflow.inputs, run);
  if (snapshot.evidence === 'design-baseline') {
    await baseline(root, directory, workflow, outcome, snapshot.settings.designSource);
  } else if (snapshot.evidence === 'token-map') {
    const design = workflow.runs.design;
    requireEvidence(design?.outcome?.status === 'passed', '缺少已核验的设计基线');
    const data = await document(root, directory, 'token-map.json');
    requireEvidence(data.baselineRunId === design.id, 'Token 映射未引用本次设计基线');
    const entries = array(data.mappings, 'Token 映射').map((entry) => object(entry, '映射'));
    for (const target of snapshot.targets) {
      attached(outcome, 'static', target, 'token-map.json');
      requireEvidence(entries.some((entry) => entry.target === target), 'Token 映射缺少目标 ' + target);
    }
    for (const entry of entries) {
      requireEvidence(typeof entry.target === 'string' && snapshot.targets.includes(entry.target), 'Token 映射目标无效');
      text(entry.source, '设计 Token 或组件');
      text(entry.evidence, '设计与仓库出处');
      if (entry.repository === null) {
        text(entry.reason, '未映射理由');
        if (entry.important === true) text(entry.approval, '重要样式的负责人决议');
      } else {
        text(entry.repository, '仓库真实 Token 或组件');
      }
    }
  } else if (snapshot.evidence === 'visual') {
    await visual(root, directory, workflow, run, outcome);
  } else if (snapshot.evidence === 'tracking') {
    const spec = await tracking(root, directory, workflow, run);
    for (const target of spec.cases.keys()) attached(outcome, 'tracking-baseline', target, 'tracking.json');
  } else {
    const rules = workflow.runs.tracking;
    requireEvidence(rules?.outcome?.status === 'passed' && rules.confirmation, '缺少负责人确认的埋点规则');
    const spec = await tracking(root, attemptDir(workflow.inputs, rules), workflow, rules);
    if (snapshot.evidence === 'capture') {
      await capture(root, directory, workflow, run, outcome, spec);
    } else {
      const e2e = workflow.runs.e2e;
      requireEvidence(e2e?.outcome?.status === 'passed', '缺少已验收的同批 QA 采集交接');
      const sample = await capture(root, attemptDir(workflow.inputs, e2e), workflow, e2e, e2e.outcome, spec);
      await reconcile(root, directory, workflow, run, outcome, spec, sample, e2e);
    }
  }
}
