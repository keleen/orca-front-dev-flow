import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
export const pluginRoot = fileURLToPath(new URL('../', import.meta.url));
export const roleNames = ['requirement', 'design', 'development', 'qa', 'analytics', 'analytics-parity', 'coordinator'];
const skillId = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const sha = /^[a-f0-9]{64}$/;
const maxFile = 16 * 1024 * 1024;
const badFile = /(^|\/)(?:\.git|\.env(?:\.[^/]+)?|__pycache__|node_modules|[^/]+\.(?:key|pem|pyc))(?:\/|$)/i;
export const hash = (value) => createHash('sha256').update(value).digest('hex');

export async function json(path) {
  try {
    const file = await lstat(path);
    if (!file.isFile() || file.size > maxFile) throw new Error('无效的 Skill 清单文件');
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

export async function save(path, value) {
  const temp = path + '.' + randomUUID() + '.tmp';
  await writeFile(temp, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  try {
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}

export async function privateDirectory(path = join(homedir(), '.orca-front-dev-flow')) {
  await mkdir(path, { mode: 0o700, recursive: true });
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.mode & 0o077 || await realpath(path) !== path) {
    throw new Error('Skill 数据目录必须为本机私有目录（0700）');
  }
  return path;
}

export async function storeDirectory(root, ...parts) {
  let path = root;
  for (const part of parts) {
    if (!/^[a-z0-9]+(?:[-.][a-z0-9]+)*$/.test(part)) throw new Error('Skill 目录标识无效');
    path = await privateDirectory(join(path, part));
  }
  return path;
}

export async function pluginManifest() {
  const [catalog, lock, ...roles] = await Promise.all([
    json(join(pluginRoot, 'skills/catalog.json')),
    json(join(pluginRoot, 'skills/skills.lock.json')),
    ...roleNames.map((role) => json(join(pluginRoot, 'bots', role, 'skills.json'))),
  ]);
  if (catalog?.schemaVersion !== 1 || lock?.schemaVersion !== 1 || roles.some((role, i) => role?.role !== roleNames[i]))
    throw new Error('插件的 Skill 清单版本无效');
  return { catalog: catalog.skills, lock: lock.skills, roles: Object.fromEntries(roles.map((role) => [role.role, role.stages])) };
}

export async function archiveManifest(stateRoot, manifest) {
  const digest = hash(JSON.stringify(manifest));
  const dir = await storeDirectory(stateRoot, 'skill-manifests');
  const path = join(dir, digest + '.json');
  if (!(await json(path))) await save(path, manifest);
  return digest;
}

export async function readManifest(stateRoot, digest) {
  if (!sha.test(digest)) throw new Error('Skill 清单摘要无效');
  const value = await json(join(await storeDirectory(stateRoot, 'skill-manifests'), digest + '.json'));
  if (!value || hash(JSON.stringify(value)) !== digest) throw new Error('锁定的 Skill 清单不存在或已变化');
  return value;
}

export function resolveDependencies(manifest, role, stage, conditions, additional = []) {
  const entries = manifest.roles[role]?.[stage] ?? [];
  const matching = entries.filter(({ when }) => Object.entries(when ?? {}).every(
    ([key, value]) => Array.isArray(value) ? value.includes(conditions[key]) : value === conditions[key],
  ));
  const ids = new Set();
  const visiting = new Set();
  function include(id) {
    if (ids.has(id)) return;
    if (!Object.hasOwn(manifest.catalog, id)) throw new Error('未登记的 Skill ' + id);
    if (visiting.has(id)) throw new Error('Skill 依赖存在循环 ' + id);
    visiting.add(id);
    for (const dependency of manifest.catalog[id].requires ?? []) include(dependency);
    visiting.delete(id);
    ids.add(id);
  }
  for (const id of [...matching.flatMap(({ requiredSkills }) => requiredSkills), ...additional]) include(id);
  return { ids: [...ids], tools: [...new Set(matching.flatMap(({ requiredTools }) => requiredTools))] };
}

async function members(directory, prefix = '', result = new Map()) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const name = prefix + entry.name;
    if (badFile.test(name) || /[\0-\x1f\\]/.test(name)) throw new Error('Skill 包含不应分发的文件 ' + name);
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      await members(path, name + '/', result);
      continue;
    }
    if (!entry.isFile() || (await lstat(path)).size > maxFile || result.size >= 2000)
      throw new Error('Skill 包包含无效文件 ' + name);
    const bytes = await readFile(path);
    const size = (result.totalBytes ?? 0) + bytes.length;
    if (size > 64 * 1024 * 1024) throw new Error('Skill 包超出大小限制');
    result.totalBytes = size;
    result.set(name, bytes);
  }
  return result;
}

export async function inspectPackage(directory, id, entry, externalReferences = []) {
  if (!skillId.test(id) || await realpath(directory) !== directory)
    throw new Error('Skill 名称或真实路径无效');
  const files = await members(directory);
  const document = files.get('SKILL.md')?.toString('utf8');
  const metadata = document?.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1];
  if (!metadata || metadata.match(/^name:\s*([\w-]+)\s*$/m)?.[1] !== id || !/^description:\s*\S/m.test(metadata))
    throw new Error(id + ' 的 SKILL.md 缺少规范名称或描述');
  for (const file of entry.entries ?? []) {
    if (!files.get(file)?.length) throw new Error(id + ' 缺少脚本入口 ' + file);
  }
  for (const [name, bytes] of files) {
    if (!name.endsWith('.md')) continue;
    const markdown = bytes.toString('utf8')
      .replace(/^```[^\n]*\n[\s\S]*?^```[^\n]*$/gm, '');
    for (const match of markdown.matchAll(/\[[^\]\n]+\]\(<?([^\s)>]+)>?(?:\s+"[^"]*")?\)/g)) {
      const link = match[1].split('#')[0];
      if (!link || /^[\w+.-]+:|^\//.test(link) || externalReferences.includes(link)) continue;
      const decoded = decodeURIComponent(link);
      const destination = relative(directory, resolve(directory, dirname(name), decoded)).split(sep).join('/');
      if (!destination || files.has(destination) || [...files.keys()].some((file) => file.startsWith(destination.replace(/\/$/, '') + '/'))) continue;
      throw new Error(id + ' 的相对引用不存在 ' + link + '（' + name + '）');
    }
  }
  const digest = createHash('sha256');
  for (const name of [...files.keys()].sort()) digest.update(name + '\0' + hash(files.get(name)) + '\n');
  return { digest: digest.digest('hex'), files: [...files.keys()].sort() };
}

export async function activeLocks(stateRoot) {
  const path = join(stateRoot, 'skill-active');
  const entries = await readdir(path).catch((error) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  if (entries.length && await realpath(path) !== path) throw new Error('活动 Skill 目录不能是符号链接');
  const names = entries.filter((name) => name.endsWith('.json') && skillId.test(basename(name, '.json')));
  return Object.fromEntries(await Promise.all(names.map(async (name) => [basename(name, '.json'), await json(join(path, name))])));
}

export function lockFor(manifest, id, installed) {
  return manifest.catalog[id]?.distribution === 'team' ? installed[id] : manifest.lock[id];
}

export async function managedSkill(stateRoot, manifest, id, lock) {
  if (!Object.hasOwn(manifest.catalog, id) || !sha.test(lock?.digest) || typeof lock.version !== 'string')
    throw new Error('缺少 ' + id + ' 的锁定版本');
  const directory = join(stateRoot, 'skill-packages', id, lock.digest);
  const observed = await inspectPackage(directory, id, manifest.catalog[id], lock.externalReferences);
  if (observed.digest !== lock.digest) throw new Error(id + ' 安装内容与锁定摘要不符');
  return { id, version: lock.version, digest: lock.digest, entry: join(directory, 'SKILL.md') };
}

/** Read blobs without checking out or executing upstream code. */
async function download(lock, destination) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(lock.repository) || !/^[a-f0-9]{40}$/.test(lock.commit))
    throw new Error('公共 Skill 锁缺少有效的 Git 来源');
  const repo = await mkdtemp(join(tmpdir(), 'orca-skill-git-'));
  const run = async (...args) => (await exec('git', args, {
    cwd: repo, encoding: 'buffer', timeout: 60_000, maxBuffer: maxFile,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  })).stdout;
  try {
    await run('init', '--quiet');
    await run('fetch', '--quiet', '--depth=1', 'https://github.com/' + lock.repository + '.git', lock.commit);
    const list = (await run('ls-tree', '-rz', lock.commit, '--', lock.path)).toString().split('\0').filter(Boolean);
    if (!list.length) throw new Error('公共 Skill 在锁定的提交中不存在');
    for (const row of list) {
      const tab = row.indexOf('\t');
      const [mode, type, object] = row.slice(0, tab).split(' ');
      const source = row.slice(tab + 1);
      const file = source.slice(lock.path.length + 1);
      if (!source.startsWith(lock.path + '/') || !/^(100644|100755)$/.test(mode) ||
          type !== 'blob' || !pathsInside(file) || badFile.test(file))
        throw new Error('公共 Skill 包含无效文件 ' + file);
      const path = join(destination, file);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, await run('cat-file', 'blob', object), { flag: 'wx', mode: mode === '100755' ? 0o700 : 0o600 });
    }
    if (lock.licensePath) {
      await writeFile(join(destination, basename(lock.licensePath)),
        await run('show', lock.commit + ':' + lock.licensePath), { flag: 'wx', mode: 0o600 });
    }
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
}

function pathsInside(file) {
  return !isAbsolute(file) && !/[\x00-\x1f\\]/.test(file) &&
    file.split('/').every((part) => part && part !== '.' && part !== '..');
}

export async function installPackage(stateRoot, manifest, id, lock, source) {
  if (!Object.hasOwn(manifest.catalog, id) || !sha.test(lock?.digest))
    throw new Error('缺少已登记的 Skill 摘要 ' + id);
  const catalog = manifest.catalog[id];
  const parent = await storeDirectory(stateRoot, 'skill-packages', id);
  const installed = join(parent, lock.digest);
  if (await lstat(installed).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  })) return managedSkill(stateRoot, manifest, id, lock);
  const staging = await mkdtemp(join(parent, '.stage-'));
  try {
    if (catalog.distribution === 'public') {
      await download(lock, staging);
    } else {
      const original = catalog.distribution === 'bundled' ? join(pluginRoot, 'skills', id) : source;
      if (!original || !isAbsolute(original)) throw new Error('请提供明确授权的团队 Skill 绝对目录');
      const verified = await inspectPackage(original, id, catalog, lock.externalReferences);
      if (verified.digest !== lock.digest) throw new Error(id + ' 来源摘要不匹配');
      for (const file of verified.files) {
        const output = join(staging, file);
        await mkdir(dirname(output), { recursive: true });
        await copyFile(join(original, file), output);
      }
    }
    const staged = await inspectPackage(staging, id, catalog, lock.externalReferences);
    if (staged.digest !== lock.digest) throw new Error(id + ' 整包摘要不匹配');
    try {
      await rename(staging, installed);
    } catch (error) {
      if (!['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error;
    }
    return managedSkill(stateRoot, manifest, id, lock);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

export async function publishNative(skill, destination, catalog, lock) {
  await mkdir(destination, { recursive: true });
  if (await realpath(destination) !== destination) throw new Error('Codex Skill 目录真实路径不匹配');
  const target = join(destination, skill.id);
  try {
    const existing = await inspectPackage(target, skill.id, catalog, lock.externalReferences);
    if (existing.digest !== skill.digest) throw new Error('已有同名异版 Skill，保留原目录 ' + target);
    return target;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const from = dirname(skill.entry);
  const contents = await inspectPackage(from, skill.id, catalog, lock.externalReferences);
  await mkdir(target, { mode: 0o700 });
  try {
    // Codex discovery only sees SKILL.md after the rest of the package is present.
    for (const file of contents.files.filter((file) => file !== 'SKILL.md')) {
      const output = join(target, file);
      await mkdir(dirname(output), { recursive: true });
      await copyFile(join(from, file), output);
    }
    const temporary = join(target, '.SKILL.md-' + randomUUID());
    await copyFile(skill.entry, temporary);
    await rename(temporary, join(target, 'SKILL.md'));
    return target;
  } catch (error) {
    await rm(target, { recursive: true, force: true });
    throw error;
  }
}
