/** Repository configuration is descriptive; executable settings stay in the owner's private file. */
export type Profile = {
  mode: 'clarify' | 'delivery';
  archive: string;
  targets: { id: string; label: string; paths: string[] }[];
  verification: string;
  dependencies?: {
    designSource?: 'project' | 'figma' | 'export';
    browser?: 'repository' | 'playwright';
    storybook?: boolean;
    capture?: 'repository' | 'cdp';
    prdMcp?: string;
    figmaMcp?: string;
  };
};

export const configPath = '.orca/frontend-workflow.json';
export const defaultProfile: Profile = {
  mode: 'clarify',
  archive: 'docs/requirements',
  targets: [{ id: 'web', label: 'Web', paths: [] }],
  verification: '',
};
export const targetPattern = /^[a-z][a-z0-9-]{0,29}$/;

export function safeProjectPath(path: unknown): path is string {
  return (
    typeof path === 'string' &&
    path.length <= 240 &&
    /^[\w@-][\w.@ -]*(?:\/[\w@-][\w.@ -]*)*$/.test(path)
  );
}

export function coversPath(owner: string, path: string): boolean {
  return path === owner || path.startsWith(owner + '/');
}

export function parseProfile(raw: unknown): Profile {
  if (raw === undefined) return structuredClone(defaultProfile);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('工作流配置无效');
  const profile = { ...defaultProfile, ...raw } as Profile;
  if (
    !['clarify', 'delivery'].includes(profile.mode) ||
    !safeProjectPath(profile.archive) ||
    typeof profile.verification !== 'string' ||
    profile.verification.length > 4000 ||
    !Array.isArray(profile.targets) ||
    !profile.targets.length ||
    profile.targets.length > 12
  )
    throw new Error('工作流配置无效：检查 mode、archive、targets 和 verification');
  const ids = new Set<string>();
  const dependencies = profile.dependencies;
  if (dependencies !== undefined && (
    !dependencies ||
    typeof dependencies !== 'object' ||
    Array.isArray(dependencies) ||
    Object.keys(dependencies).some((key) => !['designSource', 'browser', 'storybook', 'capture', 'prdMcp', 'figmaMcp'].includes(key)) ||
    (dependencies.designSource !== undefined && !['project', 'figma', 'export'].includes(dependencies.designSource)) ||
    (dependencies.browser !== undefined && !['repository', 'playwright'].includes(dependencies.browser)) ||
    (dependencies.capture !== undefined && !['repository', 'cdp'].includes(dependencies.capture)) ||
    (dependencies.storybook !== undefined && typeof dependencies.storybook !== 'boolean') ||
    [dependencies.prdMcp, dependencies.figmaMcp].some(
      (value) => value !== undefined && (typeof value !== 'string' || !/^[\w.-]{1,100}$/.test(value)),
    )
  )) throw new Error('工作流依赖配置无效');
  for (const target of profile.targets) {
    if (
      !target ||
      typeof target.id !== 'string' ||
      !targetPattern.test(target.id) ||
      target.id === 'all' ||
      ids.has(target.id) ||
      typeof target.label !== 'string' ||
      !target.label.trim() ||
      target.label.length > 80 ||
      !Array.isArray(target.paths) ||
      target.paths.length > 30 ||
      !target.paths.every(
        (path) =>
          safeProjectPath(path) &&
          !coversPath(path, profile.archive) &&
          !coversPath(profile.archive, path) &&
          !coversPath(path, 'test-results') &&
          !coversPath('test-results', path),
      )
    )
      throw new Error('目标 ID、显示名称或模块路径无效');
    ids.add(target.id);
  }
  return {
    mode: profile.mode,
    archive: profile.archive,
    targets: profile.targets.map(({ id, label, paths }) => ({ id, label, paths: [...paths] })),
    verification: profile.verification,
    ...(dependencies ? { dependencies } : {}),
  };
}

export function scopes(profile: Profile): string[] {
  const ids = profile.targets.map(({ id }) => id);
  return ids.length === 1 ? ids : ['all', ...ids];
}
