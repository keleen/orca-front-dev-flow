import assert from 'node:assert/strict';
import { test } from 'orca/testing';
import { parseProfile } from './config';
import type { Project } from './coordinator-intake';
import { emptyInputs } from './model';
import { runningVersions } from './test-deployment';

test('独立版本端点不一致时拒绝真实验收', async () => {
  const commit = 'a'.repeat(40);
  const profile = parseProfile({
    targets: [
      { id: 'desktop', label: '桌面端', paths: [] },
      { id: 'mobile', label: '移动端', paths: [] },
    ],
  });
  const inputs = { ...emptyInputs, scope: 'all', profile };
  const project: Project = {
    key: 'fixture',
    repoId: '00000000-0000-4000-8000-000000000000',
    baseBranch: 'refs/heads/main',
    sources: [],
    ci: {
      command: '/bin/false',
      args: [],
      environment: 'staging',
      versions: {
        desktop: 'https://staging.example.test/desktop',
        mobile: 'https://staging.example.test/mobile',
      },
    },
  };
  const fetchOriginal = globalThis.fetch;
  let mobileCommit = 'b'.repeat(40);
  globalThis.fetch = async (url, options) => {
    assert.equal(options?.redirect, 'error');
    assert.equal(options?.cache, 'no-store');
    return Response.json({ commit: String(url).endsWith('/mobile') ? mobileCommit : commit });
  };
  try {
    await assert.rejects(runningVersions(project, inputs, commit), /mobile.*不符/);
    mobileCommit = commit;
    const verified = await runningVersions(project, inputs, commit);
    assert.deepEqual(
      verified.map(({ target }) => target),
      ['desktop', 'mobile'],
    );
  } finally {
    globalThis.fetch = fetchOriginal;
  }
});
