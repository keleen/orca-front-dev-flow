import assert from 'node:assert/strict';

import { mockHost, mount, test } from 'orca/testing';

import * as panel from './panel';
import { blank, dashboard } from './panel.check.ts';
import type { Draft } from './coordinator-intake';
import { defaultPlan, type Plan } from './plan';

test('从空工作区填写真实表单后打开需求总览', async () => {
  const calls: string[] = [];
  const view = await mount(panel, {
    host: mockHost({
      capabilities: ['workspace:read'],
      requests: {
        'workflow.view': blank,
        'workflow.create': ({ inputs }) => {
          calls.push(inputs.id, inputs.title, inputs.prd, inputs.prdVersion);
          return dashboard;
        },
      },
    }),
  });
  try {
    await view.press({ text: '新建需求' });
    await view.type({ label: '需求编号' }, 'REQ-DEMO-001');
    await view.type({ label: '需求标题' }, '筛选抽屉与列表联动');
    await view.type({ label: 'PRD Markdown' }, '验证筛选行为');
    await view.type({ label: 'PRD 版本' }, 'v1');
    await view.press({ text: '创建需求目录' });
    assert.deepEqual(calls, ['REQ-DEMO-001', '筛选抽屉与列表联动', '验证筛选行为', 'v1']);
    assert.match(view.summary().join('\n'), /筛选抽屉与列表联动/);
    assert.equal(view.errors.length, 0);
    assert.equal(view.warnings.length, 0);
  } finally {
    view.unmount();
  }
});

test('流程图节点保留阶段操作，并展示前置阶段与签收限制', async () => {
  const dispatched: string[] = [];
  const view = await mount(panel, {
    host: mockHost({
      capabilities: ['workspace:read'],
      requests: {
        'workflow.view': dashboard,
        'workflow.run': ({ stage }) => {
          if (stage) dispatched.push(stage);
          return dashboard;
        },
      },
    }),
  });
  try {
    assert.equal(view.find({ type: 'Button', text: '最终签收' })?.disabled, true);
    await view.press({ text: '设计基线' });
    assert.ok(view.find({ type: 'Heading', text: '设计基线' }));
    await view.press({ text: '派发阶段' });
    assert.deepEqual(dispatched, ['design']);

    await view.press({ text: '联调与 E2E' });
    assert.ok(view.find({ type: 'Heading', text: '真实联调与 E2E' }));
    assert.ok(view.find({ text: '前置 · 业务实现与 Mock、测试用例' }));
    assert.equal(view.find({ text: '派发阶段' }), null);
    assert.equal(view.errors.length, 0);
    assert.equal(view.warnings.length, 0);
  } finally {
    view.unmount();
  }
});

test('协调面板预览专项节点并保存实际流程', async () => {
  const inputs = { ...dashboard.workflow!.inputs, ui: 'no' as const, analytics: 'no' as const };
  const draft: Draft = {
    id: inputs.id,
    project: 'example',
    source: 'https://work.example.test/REQ-DEMO-001',
    inputs,
    plan: defaultPlan(inputs),
    index: '/fixture/index.json',
    available: { prd: 'v1' },
    snapshots: [],
    gaps: [],
    branch: 'feature/fixture',
  };
  let saved: Plan | undefined;
  const view = await mount(panel, {
    host: mockHost({
      capabilities: ['workspace:read'],
      requests: {
        'workflow.view': dashboard,
        'workflow.bots': () => [],
        'coordinator.drafts': { drafts: [draft] },
        'coordinator.start': ({ plan }) => {
          saved = plan;
          return { ...draft, started: true };
        },
        'coordinator.open': { opened: true },
      },
    }),
  });
  try {
    await view.press({ text: '协调需求' });
    await view.select({ label: '选择需求工作流' }, 'example/' + draft.id);
    await view.press({ text: '添加专项回归' });
    await view.type({ label: '节点名称' }, '首屏性能回归', { replace: true });
    assert.ok(view.find({ type: 'Button', text: '首屏性能回归' }));
    await view.press({ text: '启动已配置流程' });
    assert.equal(
      saved?.nodes.find(({ id }) => id === 'custom-regression-1')?.label,
      '首屏性能回归',
    );
    assert.deepEqual(saved?.nodes.find(({ id }) => id === 'custom-regression-1')?.needs, [
      'deploy',
    ]);
    assert.equal(view.warnings.length, 0, JSON.stringify(view.warnings));
    assert.equal(view.errors.length, 0);
  } finally {
    await view.unmount();
  }
});
