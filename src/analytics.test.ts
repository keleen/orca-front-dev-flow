import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { test } from 'orca/testing';

import { attemptDir, verifiedOutcome, writeJson } from './files';
import { emptyInputs, type Check, type Run } from './model';

test('单路接受独立上报和入库证据，拒绝用同一文件冒充两类证据', async () => {
  const root = await mkdtemp(join(tmpdir(), 'orca-evidence-'));
  const inputs = { ...emptyInputs, id: 'REQ-1', testVersion: 'test-v1' };
  const run: Run = {
    id: randomUUID(),
    stage: 'analytics',
    botId: randomUUID(),
    batch: randomUUID(),
    startedAt: new Date().toISOString(),
  };
  const dir = join(root, attemptDir(inputs, run));
  const check = (kind: Check['kind'], file: string): Check => ({
    kind,
    target: 'web',
    environment: 'test',
    version: inputs.testVersion,
    files: [file],
    status: 'passed',
    details: 'Fixture: one matched event',
  });
  try {
    await mkdir(dir, { recursive: true });
    for (const file of ['report.md', 'browser.md', 'ingestion.md']) {
      await writeFile(join(dir, file), 'Fixture evidence');
    }
    const result = {
      schemaVersion: 1,
      runId: run.id,
      stage: run.stage,
      report: 'report.md',
      status: 'passed',
      summary: 'Fixture',
      checks: [
        check('analytics-browser', 'browser.md'),
        check('analytics-ingestion', 'ingestion.md'),
      ],
    };
    await writeJson(join(dir, 'result.json'), result);
    assert.equal((await verifiedOutcome(root, inputs, run))?.outcome.status, 'passed');
    const duplicate = {
      ...result,
      checks: [result.checks[0], check('analytics-ingestion', 'browser.md')],
    };
    await writeJson(join(dir, 'result.json'), duplicate);
    await assert.rejects(verifiedOutcome(root, inputs, run), /独立证据/);
  } finally {
    await rm(root, { recursive: true });
  }
});
