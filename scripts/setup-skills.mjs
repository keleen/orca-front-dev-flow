import { execFile } from 'node:child_process';
import { lstat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import {
  activeLocks, inspectPackage, installPackage, json, lockFor, managedSkill,
  pluginManifest, privateDirectory, publishNative, resolveDependencies, roleNames, save,
  storeDirectory,
} from './skill-packages.mjs';

const exec = promisify(execFile);
const { values, positionals: [command, id, ...extra] } = parseArgs({
  allowPositionals: true,
  options: {
    role: { type: 'string' },
    stage: { type: 'string' },
    context: { type: 'string' },
    approve: { type: 'string', multiple: true },
    source: { type: 'string' },
    digest: { type: 'string' },
    version: { type: 'string' },
    maintainer: { type: 'string' },
    license: { type: 'string' },
    native: { type: 'string' },
  },
});

async function main() {
  if (extra.length || !['plan', 'install', 'verify', 'inspect', 'activate'].includes(command)) {
    throw new Error('用法：setup-skills.mjs plan|install|verify --role <role> --stage <stage> [--context <JSON>]，或指定 Skill ID');
  }
  const manifest = await pluginManifest();
  if (id && !Object.hasOwn(manifest.catalog, id)) throw new Error('Skill 未登记：' + id);
  if (command === 'inspect') {
    if (!id || !values.source) throw new Error('inspect <Skill> --source <绝对路径>');
    const entry = manifest.catalog[id];
    const related = (entry.requires ?? []).map((other) => '../' + other + '/SKILL.md');
    return inspectPackage(values.source, id, entry, related);
  }
  const stateRoot = join(homedir(), '.orca-front-dev-flow');
  if (command === 'install' || await lstat(stateRoot).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  })) await privateDirectory(stateRoot);
  if (command === 'activate') {
    if (!id || manifest.catalog[id].distribution !== 'team' || !/^[a-f0-9]{64}$/.test(values.digest ?? ''))
      throw new Error('activate <团队 Skill> --digest <已安装摘要>');
    const history = await storeDirectory(stateRoot, 'skill-history', id);
    const lock = await json(join(history, values.digest + '.json'));
    const skill = await managedSkill(stateRoot, manifest, id, lock);
    await selectLock(stateRoot, id, lock);
    return skill;
  }

  if (id && (values.role || values.stage)) throw new Error('请指定 Skill 或角色阶段');
  if (!id && (!roleNames.includes(values.role) || !manifest.roles[values.role]?.[values.stage]))
    throw new Error('请指定有效的角色和阶段');
  const context = JSON.parse(values.context ?? '{}');
  if (!context || Array.isArray(context) || typeof context !== 'object') throw new Error('阶段条件应为 JSON 对象');
  const { ids, tools } = id
    ? resolveDependencies(manifest, '', '', {}, [id])
    : resolveDependencies(manifest, values.role, values.stage, context);
  const active = await activeLocks(stateRoot);
  if (values.source) {
    if (!id || command !== 'install' || manifest.catalog[id].distribution !== 'team' ||
        !values.digest || !values.version?.trim() || !values.maintainer?.trim() || !values.license?.trim())
      throw new Error('导入团队包须指定目录、已审核摘要、版本、维护者和分发许可证');
    active[id] = {
      digest: values.digest, version: values.version, maintainer: values.maintainer, license: values.license,
      externalReferences: (manifest.catalog[id].requires ?? []).map((other) => '../' + other + '/SKILL.md'),
    };
  }
  const result = [];
  // Resolve prerequisite packages before the selected package. An unfulfilled team import cannot become active.
  for (const key of ids) {
    const entry = manifest.catalog[key];
    const lock = lockFor(manifest, key, active);
    const base = { id: key, ...entry, lock };
    let skill;
    try {
      skill = await managedSkill(stateRoot, manifest, key, lock);
    } catch (error) {
      if (command === 'plan') {
        result.push({ ...base, state: 'missing', reason: lock ? String(error.message) : '待安装授权的团队包' });
        continue;
      }
      if (command === 'verify') throw error;
      if (entry.distribution === 'public' && !values.approve?.includes(lock?.digest))
        throw new Error(key + ' 尚需审核锁定来源和许可；确认后以 --approve <整包摘要> 安装');
      skill = await installPackage(stateRoot, manifest, key, lock, key === id ? values.source : undefined);
    }

    if (command === 'install' && values.source && key === id) await selectLock(stateRoot, id, lock);
    if (command === 'install' && values.native) {
      if (!['user', 'project'].includes(values.native)) throw new Error('--native 支持 user 或 project');
      const root = values.native === 'user' ? homedir() : (await exec('git', ['rev-parse', '--show-toplevel'])).stdout.trim();
      await publishNative(skill, join(root, '.agents', 'skills'), entry, lock);
    }
    result.push({ ...base, state: 'ready', ...skill });
  }
  return { skills: result, tools };
}

async function selectLock(stateRoot, id, lock) {
  const history = await storeDirectory(stateRoot, 'skill-history', id);
  await save(join(history, lock.digest + '.json'), lock);
  await save(join(await storeDirectory(stateRoot, 'skill-active'), id + '.json'), lock);
}

main().then((result) => console.log(JSON.stringify(result, null, 2))).catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
