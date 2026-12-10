import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import { test } from 'orca/testing';

import { roles } from './model';

test('所有 Orca Bot 都有显示名、职责模板及 README 安装指引', async () => {
  const read = (path: string) => readFile(new URL(path, import.meta.url), 'utf8');
  const readme = await read('../README.md');
  assert.ok(readme.includes('安装插件不会自动创建 Bot'));
  for (const [role, name] of Object.entries({ ...roles, coordinator: '前端需求协调 Bot' })) {
    const path = 'bots/' + role + '/SOUL.md';
    const soul = await read('../' + path);
    assert.equal(soul.split('\n')[0], '# ' + name);
    assert.ok(soul.includes('角色 ID：`' + role + '`'));
    assert.ok(soul.includes('## 职责与交付'));
    assert.ok(readme.includes('](' + path + ')'));
  }
});
