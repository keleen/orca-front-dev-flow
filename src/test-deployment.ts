import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';

import type { Project } from './coordinator-intake';
import { targets, type Inputs } from './model';

const exec = promisify(execFile);
const gitSha = /^[a-f0-9]{40}$/;

/** Only a configured release adapter can contact CI. Calls for a given SHA replay one release. */
export async function testDeployment(
  project: Project,
  root: string,
  inputs: Inputs,
  revision: string,
) {
  const ci = project.ci;
  if (
    !ci ||
    !inputs.testUrl ||
    targets(inputs.scope, inputs.profile).some((target) => !ci.versions[target])
  ) {
    throw new Error('缺少测试流水线或目标端运行版本查询入口');
  }
  if (!gitSha.test(revision) || (await head(root)) !== revision)
    throw new Error('待部署提交已变更');
  const key = createHash('sha256')
    .update(JSON.stringify([project.repoId, ci.environment, inputs.id, revision]))
    .digest('hex');
  const request = Buffer.from(
    JSON.stringify({
      environment: ci.environment,
      commit: revision,
      directory: root,
      requirement: inputs.id,
      targets: targets(inputs.scope, inputs.profile),
      idempotencyKey: key,
    }),
  ).toString('base64url');
  const { stdout } = await exec(ci.command, [...ci.args, 'ensure-test-deployment', request], {
    cwd: root,
    maxBuffer: 256 * 1024,
    timeout: 85_000,
  }).catch((error: NodeJS.ErrnoException & { stderr?: string; killed?: boolean }) => {
    const status = error.stderr?.trim().split('\n').at(-1);
    const detail =
      status && /^(云效|测试|有已提交)/.test(status) ? '：' + status.slice(0, 160) : '';
    throw new Error('测试 CI 适配器调用失败' + detail);
  });
  const result = JSON.parse(stdout) as {
    state: string;
    key: string;
    commit: string;
    runUrl?: string;
  };
  if (result.key !== key || result.commit !== revision)
    throw new Error('CI 回执与待部署版本不一致');
  if (result.state === 'pending') return;
  if (
    result.state !== 'succeeded' ||
    !result.runUrl ||
    new URL(result.runUrl).protocol !== 'https:'
  ) {
    throw new Error('测试流水线未提供成功回执');
  }

  const verified = await runningVersions(project, inputs, revision);
  return { key, version: revision, runUrl: result.runUrl, at: new Date().toISOString(), verified };
}

/** Read independent runtime version evidence for each configured target. */
export async function runningVersions(project: Project, inputs: Inputs, revision: string) {
  return Promise.all(
    targets(inputs.scope, inputs.profile).map(async (target) => {
      const url = project.ci?.versions[target];
      if (!url) throw new Error('缺少 ' + target + ' 测试运行版本查询入口');
      const response = await fetch(url, {
        redirect: 'error',
        cache: 'no-store',
        signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) throw new Error('无法读取 ' + target + ' 测试站运行版本');
      const value = (await response.json()) as { commit?: string };
      if (value.commit !== revision) throw new Error(target + ' 测试站实际运行版本与 CI 回执不符');
      return { target, url };
    }),
  );
}

/** Integrate and deploy only a tracked Git commit in the selected worktree. */
export async function head(root: string): Promise<string> {
  const { stdout } = await exec('git', ['rev-parse', 'HEAD'], { cwd: root, timeout: 5000 });
  return stdout.trim();
}

/** Fingerprint actual deliverable paths, including uncommitted edits after deployment. */
export async function codeState(root: string, paths: string[]): Promise<string> {
  const selected = [...new Set(paths)].sort();
  if (!selected.length) return head(root);
  const args = {
    cwd: root,
    timeout: 8000,
    maxBuffer: 5 * 1024 * 1024,
    env: { ...process.env, GIT_LITERAL_PATHSPECS: '1' },
  };
  const [commit, tracked, untracked] = await Promise.all([
    head(root),
    exec('git', ['diff', '--no-ext-diff', '--binary', 'HEAD', '--', ...selected], args),
    exec('git', ['ls-files', '-z', '--others', '--exclude-standard', '--', ...selected], args),
  ]);
  const hash = createHash('sha256').update(commit).update(tracked.stdout);
  for (const path of untracked.stdout.split('\0').filter(Boolean)) {
    const { stdout } = await exec('git', ['hash-object', '--no-filters', '--', path], args);
    hash.update('\0' + path + '\0' + stdout);
  }
  return hash.digest('hex');
}

/** Check committed and uncommitted paths against the approved ownership. */
export async function assertReleaseScope(root: string, base: string, paths: string[]) {
  if (!gitSha.test(base) || !paths.length) throw new Error('缺少审核过的提交基线与写入范围');
  const options = { cwd: root, timeout: 8000, maxBuffer: 3 * 1024 * 1024 };
  await exec('git', ['merge-base', '--is-ancestor', base, 'HEAD'], options);
  const [committed, dirty, untracked] = await Promise.all([
    exec('git', ['diff', '--name-only', '--no-renames', '-z', base, 'HEAD', '--'], options),
    exec('git', ['diff', '--name-only', '--no-renames', '-z', 'HEAD', '--'], options),
    exec('git', ['ls-files', '-z', '--others', '--exclude-standard'], options),
  ]);
  const covered = (name: string) =>
    paths.some((owner) => name === owner || name.startsWith(owner + '/'));
  const split = (value: string) => value.split('\0').filter(Boolean);
  if (split(committed.stdout).some((file) => !covered(file))) {
    throw new Error('待部署提交含未批准的改动范围');
  }
  if (dirty.stdout || split(untracked.stdout).some(covered)) {
    throw new Error('待部署版本还有未纳入提交的变更');
  }
}
