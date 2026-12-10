import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { copyFile, lstat, mkdir, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';

import { validateAnalyticsConfig, type AnalyticsConfig } from './analytics-config';
import { scopes, targetPattern, type Profile } from './config';
import { inside, readJson, requirementDir, validateInputs, writeJson } from './files';
import { emptyInputs, type Applicability, type Inputs, type Scope } from './model';
import { defaultPlan, validatePlan, type Plan } from './plan';

export type Project = {
  key: string;
  repoId: string;
  baseBranch: string;
  scope?: Scope;
  sources: string[];
  testUrl?: string;
  analyticsProject?: string;
  analyticsSecondaryProject?: string;
  analyticsEvidence?: AnalyticsConfig;
  ci?: {
    command: string;
    args: string[];
    environment: string;
    versions: Record<string, string>;
  };
};
export type Material = {
  key: string;
  url: string;
  version: string;
  state: 'saved' | 'missing' | 'denied';
  file?: string;
  detail?: string;
};
export type Draft = {
  id: string;
  project: string;
  source: string;
  inputs: Inputs;
  plan: Plan;
  index: string;
  available: Record<string, string>;
  gaps: string[];
  snapshots: string[];
  workspaceId?: string;
  root?: string;
  started?: boolean;
  local?: true;
  approved?: string;
  repoId?: string;
  branch: string;
  creating?: boolean;
  createRequestId?: string;
};

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const keyPattern = /^[a-z][a-z0-9-]{0,45}$/;

/** Private service directory is fixed outside the worktrees. */
export async function privateRoot(): Promise<string> {
  const path = resolve(homedir(), '.orca-front-dev-flow');
  await mkdir(path, { recursive: true, mode: 0o700 });
  const info = await lstat(path);
  if (!info.isDirectory() || info.mode & 0o077 || (await realpath(path)) !== path) {
    throw new Error('协调配置目录必须是本机私有目录（权限 0700）');
  }
  return path;
}

/** Validate links before using them for project routing or evidence references. */
export function httpsLink(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length > 3000) throw new Error('链接无效');
  const url = new URL(raw);
  if (url.protocol !== 'https:' || url.username || url.password) {
    throw new Error('请使用无内嵌凭据的 HTTPS 链接');
  }
  return url.href;
}

/** Read owner-managed project config. Provider output never controls commands or destinations. */
export async function configuredProjects(root: string): Promise<Project[]> {
  const file = await inside(root, 'projects.json');
  const stat = await lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!stat) return [];
  if (stat.mode & 0o077) throw new Error('projects.json 权限必须为 0600');
  const config = await readJson<{ projects: Project[] }>(file);
  if (!config || !Array.isArray(config.projects)) throw new Error('请先配置本机 projects.json');
  const keys = new Set<string>();
  for (const project of config.projects) {
    if (
      !project ||
      typeof project.key !== 'string' ||
      !keyPattern.test(project.key) ||
      keys.has(project.key) ||
      !uuid.test(project.repoId) ||
      !/^refs\/(heads|remotes)\/[\w./-]+$/.test(project.baseBranch) ||
      (project.scope !== undefined && !targetPattern.test(project.scope)) ||
      !Array.isArray(project.sources) ||
      !project.sources.every((site) => httpsLink(site) === new URL(site).origin + '/')
    ) {
      throw new Error('本机项目配置无效');
    }
    if (config.projects.some((other) => other !== project && other.repoId === project.repoId)) {
      throw new Error('同一仓库只能配置一个需求路由，请合并来源');
    }
    keys.add(project.key);
    if (project.testUrl) httpsLink(project.testUrl);
    for (const name of [project.analyticsProject, project.analyticsSecondaryProject]) {
      if (name !== undefined && (typeof name !== 'string' || !name.trim() || name.length > 240))
        throw new Error('埋点测试数据源配置无效');
    }
    if (
      project.analyticsSecondaryProject &&
      (!project.analyticsProject || project.analyticsSecondaryProject === project.analyticsProject)
    )
      throw new Error('双路埋点须配置两个不同的数据源');
    if (project.analyticsEvidence) {
      if (!project.analyticsProject) throw new Error('埋点验收须配置测试数据源别名');
      validateAnalyticsConfig(project.analyticsEvidence, Boolean(project.analyticsSecondaryProject));
    }
    if (project.ci) {
      const ci = project.ci;
      if (
        !project.testUrl ||
        !isAbsolute(ci.command) ||
        !Array.isArray(ci.args) ||
        !ci.args.every((value) => typeof value === 'string') ||
        !/^(test|staging|qa|uat)([-\w]*)$/i.test(ci.environment) ||
        !ci.versions ||
        !Object.keys(ci.versions).length ||
        Object.keys(ci.versions).some((target) => !targetPattern.test(target))
      )
        throw new Error('测试 CI 配置无效');
      Object.values(ci.versions).forEach(httpsLink);
    }
  }
  return config.projects;
}

/** First use the authorized sources, then snapshot their actual bytes for an immutable intake. */
export async function intake(
  root: string,
  submission: string,
  projects: Project[],
  profileFor: (project: Project) => Promise<Profile>,
): Promise<Draft> {
  if (!uuid.test(submission)) throw new Error('资料提交编号无效');
  const incoming = 'incoming/' + submission;
  const raw = await readJson<{
    source: string;
    id: string;
    title: string;
    scope?: Scope;
    project?: string;
    ui: Applicability;
    api: Applicability;
    analytics: Applicability;
    materials: Material[];
  }>(await inside(root, incoming + '/intake.json'));
  if (!raw) throw new Error('没有找到 Bot 采集的 intake.json');
  const source = httpsLink(raw.source);
  const matches = projects.filter(
    (item) =>
      item.sources.some((site) => new URL(site).origin === new URL(source).origin) &&
      (!raw.project || item.key === raw.project),
  );
  if (matches.length !== 1) throw new Error('需求链接没有唯一的项目配置');
  const project = matches[0];
  const id = typeof raw.id === 'string' ? raw.id.trim().toUpperCase() : '';
  const profile = await profileFor(project);
  if (profile.mode !== 'delivery') throw new Error('目标仓库尚未启用完整交付');
  const scope = raw.scope ?? project.scope ?? scopes(profile)[0];
  requirementDir(scope, id, profile);
  if (project.scope && project.scope !== 'all' && scope !== project.scope)
    throw new Error('需求目标超出本机路由范围');
  if (!Array.isArray(raw.materials) || raw.materials.length > 80) throw new Error('资料索引无效');
  const key = createHash('sha256')
    .update(project.repoId + '\0' + id)
    .digest('hex')
    .slice(0, 24);
  const branch = 'feature/' + id + '-orca-' + key.slice(0, 8);
  const base = 'snapshots/' + key;
  const snapshots: string[] = [];
  const indexed: (Omit<Material, 'file'> & { path?: string; sha256?: string })[] = [];
  const available: Record<string, string> = Object.create(null);
  const gaps = [];
  await mkdir(await inside(root, base), { recursive: true, mode: 0o700 });
  for (const [ordinal, item] of raw.materials.entries()) {
    if (!keyPattern.test(item.key) || !['saved', 'missing', 'denied'].includes(item.state)) {
      throw new Error('资料类型或状态无效');
    }
    const url = httpsLink(item.url);
    const version = typeof item.version === 'string' ? item.version.trim().slice(0, 160) : '';
    if (item.state !== 'saved') {
      const reason = typeof item.detail === 'string' ? item.detail.slice(0, 200) : '';
      indexed.push({ key: item.key, url, version, state: item.state, detail: reason });
      gaps.push(
        item.key +
          ' · ' +
          (item.state === 'denied' ? '需要读取授权' : '缺少可复查快照') +
          (reason ? ' · ' + reason : ''),
      );
      continue;
    }
    if (!version || !item.file) throw new Error(item.key + ' 缺少快照或版本');
    const path = await inside(root, incoming + '/' + item.file);
    const stat = await lstat(path);
    if (!stat.isFile() || !stat.size || stat.size > 30 * 1024 * 1024) {
      throw new Error(item.key + ' 快照为空或超出单文件限制');
    }
    const hash = createHash('sha256')
      .update(await readFile(path))
      .digest('hex');
    const suffix = item.file.split('.').at(-1)?.toLowerCase() ?? '';
    const name =
      item.key + '-' + ordinal + '-' + hash + (/^[a-z0-9]{1,8}$/.test(suffix) ? '.' + suffix : '');
    const destination = await inside(root, base + '/' + name);
    await copyFile(path, destination);
    available[item.key] = [available[item.key], version + ':' + hash].filter(Boolean).join('|');
    snapshots.push(base + '/' + name);
    indexed.push({
      key: item.key,
      url,
      version,
      state: item.state,
      path: destination,
      sha256: hash,
    });
  }
  // The primary PRD reference in Git is the permalink and version. All bytes stay outside Git.
  const prd = indexed.find((item) => item.key === 'prd' && item.state === 'saved');
  const has = (key: string) => indexed.find((item) => item.key === key && item.state === 'saved');
  const inputs = validateInputs(
    {
      ...emptyInputs,
      id,
      title: raw.title,
      scope,
      prdKind: 'url',
      prd: prd?.url ?? source,
      prdVersion: prd?.version ?? '待取得实际 PRD',
      ui: raw.ui,
      api: raw.api,
      analytics: raw.analytics,
      design: has('ui')?.url ?? '',
      contract: has('api')?.url ?? '',
      tracking: has('analytics')?.url ?? '',
      existingCases: has('test-doc')?.url ?? '',
      testUrl: project.testUrl ?? '',
      analyticsProject: project.analyticsProject ?? '',
    },
    profile,
  );
  applyProjectSettings(inputs, project);
  const index = await inside(root, base + '/index-' + submission + '.json');
  await writeJson(index, { id, source, fetchedAt: new Date().toISOString(), materials: indexed });
  return {
    id,
    project: project.key,
    repoId: project.repoId,
    source,
    inputs,
    plan: validatePlan(defaultPlan(inputs), inputs),
    index,
    snapshots,
    available: { ...available },
    gaps,
    branch,
  };
}

/** Only the owner-managed project configuration can set test destinations. */
export function applyProjectSettings(inputs: Inputs, project?: Project): void {
  inputs.testUrl = project?.testUrl ?? '';
  inputs.analyticsProject = project?.analyticsProject ?? '';
  inputs.analyticsMode = project?.analyticsSecondaryProject ? 'parity' : 'single';
  inputs.analyticsSecondaryProject = project?.analyticsSecondaryProject ?? '';
}

/** Check that indexed originals still match the bytes saved at intake. */
export async function changedSnapshots(root: string, index: string, locations: string[]) {
  const indexPath = await inside(root, index.slice(root.length + 1));
  if (index !== indexPath || !indexPath.startsWith(root + '/snapshots/')) {
    throw new Error('资料索引超出本机协调目录');
  }
  const value = await readJson<{ materials: { key: string; path?: string; sha256?: string }[] }>(
    indexPath,
  );
  if (!value) throw new Error('资料索引缺失');
  const listed = new Set(locations.map((item) => resolve(root, item)));
  const changed = new Set<string>();
  for (const { key, path, sha256 } of value.materials) {
    if (!path) continue;
    let intact = false;
    if (listed.has(path)) {
      try {
        const snapshot = await inside(root, path.slice(root.length + 1));
        const info = await lstat(snapshot);
        if (info.isFile() && info.size <= 30 * 1024 * 1024) {
          intact =
            createHash('sha256')
              .update(await readFile(snapshot))
              .digest('hex') === sha256;
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    if (!intact) changed.add(key);
  }
  return changed;
}
