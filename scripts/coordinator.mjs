import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { installPackage, pluginManifest, resolveDependencies } from './skill-packages.mjs';

const exec = promisify(execFile);
const plugin = fileURLToPath(new URL('..', import.meta.url));
const cli =
  process.env.ORCA_CLI_COMMAND ||
  (process.platform === 'darwin'
    ? '/Applications/Orca.app/Contents/Resources/bin/orca'
    : 'orca-ide');

/** Open a private drop directory or submit a Bot-built intake to the local worker. */
async function main() {
  const [verb, submission, preview] = process.argv.slice(2);
  if (verb === 'new') {
    const root = resolve(homedir(), '.orca-front-dev-flow');
    await mkdir(root, { recursive: true, mode: 0o700 });
    const stat = await lstat(root);
    if (!stat.isDirectory() || stat.mode & 0o077 || (await realpath(root)) !== root) {
      throw new Error('协调配置目录权限必须为 0700');
    }
    const id = randomUUID();
    const parent = resolve(root, 'incoming');
    await mkdir(parent, { recursive: true, mode: 0o700 });
    if ((await realpath(parent)) !== parent) throw new Error('采集目录不能是符号链接');
    const directory = resolve(parent, id);
    await mkdir(directory, { mode: 0o700 });
    const manifest = await pluginManifest();
    const { ids, tools } = resolveDependencies(manifest, 'coordinator', 'intake', {});
    const skills = await Promise.all(ids.map((skill) => installPackage(root, manifest, skill, manifest.lock[skill])));
    return { submission: id, directory, projects: resolve(root, 'projects.json'), skills, tools };
  }
  if (
    verb !== 'submit' ||
    !/^[a-f0-9-]{36}$/i.test(submission ?? '') ||
    (preview && preview !== '--preview')
  ) {
    throw new Error('用法：coordinator.mjs new | submit <UUID> [--preview]');
  }
  const draft = await request('coordinator.intake', { submission });
  if (preview === '--preview')
    return { project: draft.project, id: draft.id, preview: !draft.started };
  const started = await request('coordinator.start', { project: draft.project, id: draft.id });
  return { project: started.project, id: started.id, workspaceId: started.workspaceId };
}

async function request(name, input) {
  const args = [
    'plugin',
    'dev',
    'request',
    plugin,
    name,
    '--data',
    JSON.stringify(input),
    '--environment',
    'local',
    '--timeout-ms',
    '110000',
    '--json',
  ];
  const options = { timeout: 115_000, maxBuffer: 2 * 1024 * 1024 };
  const { stdout } = await exec(cli, args, options).catch((error) => {
    if (!error.stdout?.trim()) throw new Error('无法调用 Orca 插件，请检查加载和授权状态');
    return { stdout: error.stdout };
  });
  const response = JSON.parse(stdout);
  if (!response.ok) {
    const data = response.error?.data;
    throw new Error(data?.requestMessage ?? response.error?.message ?? 'Orca 协调请求失败');
  }
  return response.result.result;
}

main()
  .then((value) => console.log(JSON.stringify(value)))
  .catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
