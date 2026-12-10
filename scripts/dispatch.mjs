import { execFile } from 'node:child_process';
import { access, lstat, readFile, rename, writeFile } from 'node:fs/promises';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { hash, managedSkill, privateDirectory, readManifest } from './skill-packages.mjs';

const exec = promisify(execFile);
const uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const bundle = '/Applications/Orca.app/Contents/Resources/bin/orca';
const batch = process.argv[2];
const cwd = process.cwd();

/** Only this Orca terminal's injected identity may be used as the dispatch sender. */
async function main() {
  if (!uuid.test(batch ?? '') || !process.env.ORCA_TERMINAL_HANDLE?.startsWith('term_')) {
    throw new Error('派单需要插件创建的本机 Orca 终端');
  }
  const directory = join(cwd, 'test-results', 'orca-frontend-workflow', batch);
  const job = JSON.parse(await readFile(join(directory, 'jobs.json'), 'utf8'));
  if (job.root !== cwd || !Array.isArray(job.runs) || job.runs.length > 3 || !job.runs.length) {
    throw new Error('派单文件与当前工作区不匹配');
  }
  const cli = process.env.ORCA_CLI_COMMAND || (process.platform === 'darwin' ? bundle : 'orca-ide');
  const receipts = await Promise.all(job.runs.map((run) => dispatch(cli, run)));
  if (!receipts.some((receipt) => receipt?.state === 'sent')) return;

  // Keep the sender alive while Bots may reply to its Orca mailbox.
  const expires = Date.now() + 25 * 60_000;
  while (Date.now() < expires) {
    const done = await Promise.all(
      job.runs.map(
        (run, index) =>
          receipts[index]?.state !== 'sent' ||
          access(join(cwd, run.directory, 'result.json')).then(
            () => true,
            () => false,
          ),
      ),
    );
    if (done.every(Boolean)) break;
    await delay(2500);
  }
}

async function dispatch(cli, run) {
  const destination = resolve(cwd, run.directory);
  if (
    !uuid.test(run.botId) ||
    !uuid.test(run.runId) ||
    !destination.startsWith(cwd + sep) ||
    isAbsolute(run.directory) ||
    typeof run.subject !== 'string' ||
    /[\r\n]/.test(run.subject)
  ) {
    throw new Error('派单条目无效');
  }

  const receiptPath = join(destination, 'delivery.json');
  const claimed = await writeFile(
    join(destination, 'dispatch.claim'),
    process.env.ORCA_TERMINAL_HANDLE,
    {
      flag: 'wx',
      mode: 0o600,
    },
  ).then(
    () => true,
    (error) => {
      if (error.code === 'EEXIST') return false;
      throw error;
    },
  );
  if (!claimed) return null;
  const brief = join(destination, 'brief.md');
  let existing;
  let sending = false;
  let receipt;
  try {
    if (!(await lstat(brief)).isFile()) throw new Error('派单简报无效');
    if (run.skillManifest) {
      const state = await privateDirectory();
      const manifest = await readManifest(state, run.skillManifest);
      if (!Array.isArray(run.skills) || run.skills.length > 25 || hash(await readFile(brief)) !== run.briefDigest)
        throw new Error('派单简报与锁定摘要不一致');
      for (const skill of run.skills) {
        const source = manifest.catalog[skill.id];
        const lock = source?.distribution === 'team'
          ? { ...skill, externalReferences: (source.requires ?? []).map((id) => '../' + id + '/SKILL.md') }
          : manifest.lock[skill.id];
        const verified = await managedSkill(state, manifest, skill.id, lock);
        if (verified.entry !== skill.entry || verified.digest !== skill.digest || verified.version !== skill.version)
          throw new Error('派单 Skill 与锁定版本不一致 ' + skill.id);
      }
    }
    existing = uuid.test(run.chatId ?? '')
      ? { id: run.chatId }
      : workflowChat(await listChats(cli, run.botId), run.subject);
    const args = [
      'orchestration',
      'send',
      '--to',
      'bot:' + run.botId,
      '--chat',
      existing?.id ?? 'new',
      '--type',
      'handoff',
      '--subject',
      run.subject,
      '--body-file',
      brief,
      '--full',
      '--json',
    ];
    sending = true;
    const result = await call(cli, args).catch(async (error) => {
      const recovery = error.data?.recovery;
      const request = recovery?.orchestrationRequestId;
      if (!uuid.test(request ?? '') || !Array.isArray(recovery?.retryCommand)) throw error;
      const observed = await call(cli, [
        'orchestration',
        'request-show',
        '--request',
        request,
        '--full',
        '--json',
      ]).catch(() => null);
      if (!['completed', 'pending'].includes(observed?.state)) throw error;
      return call(cli, [...args, '--retry-request', request]);
    });
    const listed =
      existing ??
      (await listChats(cli, run.botId)
        .then((chats) => workflowChat(chats, run.subject))
        .catch(() => null));
    receipt = {
      state: 'sent',
      messageId: result.message?.id ?? result.id,
      chatId: listed?.id ?? result.chatId,
    };
  } catch (error) {
    const rejected = new Set([
      'invalid_argument',
      'no_active_sender_terminal',
      'not_found',
      'bot_not_found',
      'bot_paused',
      'permission_denied',
      'ENOENT',
    ]);
    const requestId = error.data?.orchestrationRequestId ?? error.data?.requestId;
    receipt = {
      state: !sending || rejected.has(error.code) ? 'rejected' : 'uncertain',
      error: String(error.message || 'Orca 派单状态未知').slice(0, 500),
      ...(typeof requestId === 'string' && uuid.test(requestId) ? { requestId } : {}),
      ...(existing ? { chatId: existing.id } : {}),
    };
  }
  const temporary = receiptPath + '.tmp';
  await writeFile(temporary, JSON.stringify(receipt) + '\n', { flag: 'wx', mode: 0o600 });
  await rename(temporary, receiptPath);
  console.log(run.runId + ' ' + receipt.state);
  return receipt;
}

async function listChats(cli, botId) {
  const result = await call(cli, ['bot', 'chats', '--bot', botId, '--json']);
  return Array.isArray(result.chats) ? result.chats : [];
}

/** Orca may prefix a new chat with the sender's display name. */
function workflowChat(chats, subject) {
  const matching = chats.filter(
    ({ title, home, closed, id }) =>
      !home &&
      !closed &&
      uuid.test(id ?? '') &&
      typeof title === 'string' &&
      (title === subject || title.endsWith(': ' + subject)),
  );
  if (matching.length > 1) throw new Error('发现多个同名 Bot 会话，请先核对原派单。');
  return matching[0];
}

async function call(cli, args) {
  let stdout;
  try {
    ({ stdout } = await exec(cli, args, { cwd, timeout: 120000, maxBuffer: 2 * 1024 * 1024 }));
  } catch (error) {
    if (!error.stdout?.trim()) throw error;
    stdout = error.stdout;
  }
  const response = JSON.parse(stdout);
  if (!response.ok) throw Object.assign(new Error(response.error?.message), response.error);
  return response.result ?? {};
}

main().catch((error) => {
  console.error('Orca 派单终端：' + error.message);
  process.exitCode = 1;
});
