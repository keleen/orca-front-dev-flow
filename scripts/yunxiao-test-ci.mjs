import { execFile } from 'node:child_process';
import { lstat, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const sha = /^[a-f0-9]{40}$/;
const keyPattern = /^[a-f0-9]{64}$/;

/** Start the configured non-production pipeline once, then resume by its original receipt. */
async function main() {
  const [configFile, action, request] = process.argv.slice(2);
  if (!configFile || !isAbsolute(configFile) || action !== 'ensure-test-deployment' || !request) {
    throw new Error('用法：node yunxiao-test-ci.mjs <本机配置> ensure-test-deployment <请求>');
  }
  const config = await localJson(configFile);
  const input = JSON.parse(Buffer.from(request, 'base64url').toString('utf8'));
  if (
    !config ||
    !/^[a-z0-9_-]+$/i.test(config.organizationId ?? '') ||
    !/^\d+$/.test(String(config.pipelineId ?? '')) ||
    config.environment !== input.environment ||
    !/^(test|staging|qa|uat)[-\w]*$/i.test(input.environment) ||
    !/^https:\/\/codeup\.aliyun\.com\/[\w./-]+\.git$/.test(config.repository ?? '') ||
    !sha.test(input.commit ?? '') ||
    !keyPattern.test(input.idempotencyKey ?? '') ||
    input.directory !== process.cwd()
  )
    throw new Error('云效测试流水线配置或请求无效');
  const token = process.env.ORCA_YUNXIAO_TEST_TOKEN ?? process.env.YUNXIAO_ACCESS_TOKEN;
  if (!token) throw new Error('测试流水线缺少已授权的云效凭据');

  const directory = join(dirname(configFile), 'yunxiao-test-runs');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const file = join(directory, input.idempotencyKey + '.json');
  const url = new URL(
    '/oapi/v1/flow/organizations/' +
      config.organizationId +
      '/pipelines/' +
      config.pipelineId +
      '/runs',
    'https://openapi-rdc.aliyuncs.com',
  );
  let receipt = await localJson(file, true);
  if (!receipt) {
    // A source branch is opt-in and deterministic. The adapter verifies the remote commit before running CI.
    const ref = 'refs/heads/orca-test/' + input.commit;
    const remote = config.repository;
    let observed = await remoteHead(remote, ref);
    if (!observed && config.allowPublishTestRef === true) {
      await exec('git', ['push', remote, input.commit + ':' + ref], {
        timeout: 45_000,
        maxBuffer: 2 * 1024 * 1024,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      });
      observed = await remoteHead(remote, ref);
    }
    if (observed !== input.commit)
      throw new Error('云效无法取得待发布提交，请配置专用测试来源分支');
    receipt = { commit: input.commit, key: input.idempotencyKey, startedAt: Date.now() };
    await writeFile(file, JSON.stringify(receipt), { flag: 'wx', mode: 0o600 });
    const result = await flow(url, token, {
      params: JSON.stringify({
        runningBranchs: { [config.repository]: ref.slice('refs/heads/'.length) },
        envs: { ORCA_COORDINATOR_KEY: receipt.key, ORCA_COMMIT: input.commit },
      }),
    });
    const id = Number(result);
    if (!Number.isSafeInteger(id) || id <= 0) throw new Error('云效没有返回可恢复的运行编号');
    await save(file, { ...receipt, id });
    receipt.id = id;
  }
  if (receipt.key !== input.idempotencyKey || receipt.commit !== input.commit) {
    throw new Error('云效回执与当前测试提交不一致');
  }
  if (!Number.isSafeInteger(receipt.id)) {
    throw new Error(
      '有已提交的云效运行意图，请用 ORCA_COORDINATOR_KEY 在流水线核对原运行编号并登记到回执',
    );
  }
  const detail = await flow(new URL(url.href + '/' + receipt.id), token);
  if (
    detail.pipelineRunId !== receipt.id ||
    String(detail.pipelineId) !== String(config.pipelineId)
  ) {
    throw new Error('云效返回了其他流水线运行');
  }
  const state =
    detail.status === 'SUCCESS'
      ? 'succeeded'
      : ['FAIL', 'FAILED', 'CANCELED', 'CANCELLED', 'STOPPED'].includes(detail.status)
        ? 'failed'
        : 'pending';
  const runUrl = 'https://flow.aliyun.com/pipelines/' + config.pipelineId + '/builds/' + receipt.id;
  return { key: receipt.key, commit: receipt.commit, state, runUrl };
}

/** Read credentials only from inherited environment and reject credential-forwarding redirects. */
async function flow(url, token, body) {
  const response = await fetch(url, {
    method: body ? 'POST' : 'GET',
    redirect: 'error',
    signal: AbortSignal.timeout(12_000),
    headers: { 'x-yunxiao-token': token, 'Content-Type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (!response.ok) throw new Error('云效 API 返回 HTTP ' + response.status);
  return response.json();
}

async function remoteHead(remote, ref) {
  const { stdout } = await exec('git', ['ls-remote', '--heads', remote, ref], {
    timeout: 12_000,
    maxBuffer: 64 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  return stdout.trim().split('\t')[0];
}

async function localJson(path, allowMissing = false) {
  try {
    const stat = await lstat(path);
    if (!stat.isFile() || stat.mode & 0o077 || stat.size > 128 * 1024) {
      throw new Error('云效本机配置与回执文件权限须为 0600');
    }
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (allowMissing && error.code === 'ENOENT') return undefined;
    throw error;
  }
}

async function save(path, content) {
  const temporary = path + '.' + randomUUID() + '.tmp';
  await writeFile(temporary, JSON.stringify(content), { flag: 'wx', mode: 0o600 });
  await rename(temporary, path);
}

main()
  .then((result) => console.log(JSON.stringify(result)))
  .catch((error) => {
    // Never relay provider response bodies, shell errors or credentials.
    console.error(error.cmd ? '测试来源分支读取或发布失败' : error.message);
    process.exitCode = 1;
  });
