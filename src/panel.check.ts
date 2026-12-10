import { defineCheck } from 'orca/testing';

import { emptyInputs, stageIds, stageView, workflowIds, type Workflow } from './model';
import type { View } from './protocol';
import { defaultPlan } from './plan';

export const workspace = {
  id: 'demo',
  displayName: '示例工作区 · feature/demo',
  branch: 'feature/demo',
};
const brief: Workflow = {
  schemaVersion: 2,
  inputs: {
    ...emptyInputs,
    id: 'REQ-DEMO-001',
    title: '筛选抽屉与列表联动',
    prd: '用户选择筛选条件时，列表显示对应结果。',
    prdVersion: 'v1',
    ui: 'yes',
    api: 'yes',
    analytics: 'yes',
    design: '导出基线 v1',
    contract: 'GET /filters v1',
    tracking: 'Filter_Apply v1',
  },
  createdAt: '2026-12-08T00:00:00Z',
  prdDigest: 'demo',
  revision: 1,
  runs: {},
};

export const dashboard: View = {
  workspace,
  requirements: [{ id: brief.inputs.id, title: brief.inputs.title, scope: brief.inputs.scope }],
  workflow: brief,
  stages: stageIds.map((id) => stageView(brief, id)),
  bindings: {
    requirement: 'requirement',
    design: 'design',
    development: 'development',
    qa: 'qa',
    analytics: 'analytics',
  },
};

export const blank: View = {
  workspace,
  requirements: [],
  workflow: null,
  stages: [],
  bindings: {},
};

const coordinated: Workflow = {
  ...brief,
  coordination: {
    source: 'https://work.example.test/REQ-DEMO-001',
    project: 'example',
    index: '/fixture/index.json',
    materials: { prd: 'v1', ui: 'v1', api: 'v1', analytics: 'v1' },
    plan: defaultPlan(brief.inputs),
  },
};

export const coordinatedView: View = {
  ...dashboard,
  workflow: coordinated,
  stages: workflowIds(coordinated).map((id) => stageView(coordinated, id)),
};

export default defineCheck({
  工作流总览: { requests: { 'workflow.view': dashboard } },
  协调需求工作流: { requests: { 'workflow.view': coordinatedView } },
  空工作区: { requests: { 'workflow.view': blank } },
});
