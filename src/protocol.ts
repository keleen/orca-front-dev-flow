import type { Profile } from './config';
import type { Draft } from './coordinator-intake';
import type { Plan } from './plan';
import type { Binding, Bot, Inputs, StageId, StageView, Workflow } from './model';
import type { DependencyView } from './readiness';

export type View = {
  workspace: { id: string; displayName: string; branch: string } | null;
  profile?: Profile;
  requirements: { id: string; title: string; scope: Inputs['scope'] }[];
  workflow: Workflow | null;
  stages: StageView[];
  bindings: Binding;
  dependencies?: Partial<Record<StageId, DependencyView>>;
  message?: string;
};

type Target = { workspaceId: string; id: string; revision: number };
type Review = { by: string; note: string };

declare module 'orca' {
  interface PluginRequests {
    'coordinator.intake': { input: { submission: string }; output: Draft };
    'coordinator.start': { input: { project: string; id: string; plan?: Plan }; output: Draft };
    'coordinator.open': { input: { project: string; id: string }; output: { opened: true } };
    'coordinator.plan': { input: Target & { plan: Plan }; output: View };
    'coordinator.drafts': { output: { drafts: Draft[] } };
    'coordinator.reopen-review': { input: Target & Review; output: View };
    'workflow.view': { input: { id?: string }; output: View };
    'workflow.bots': { output: Bot[] };
    'workflow.bind': { input: { bindings: Binding }; output: Binding };
    'workflow.create': { input: { workspaceId: string; inputs: Inputs }; output: View };
    'workflow.update': { input: Target & { inputs: Inputs }; output: View };
    'workflow.run': { input: Target & { stage?: StageId }; output: View };
    'workflow.skills.prepare': { input: Target & { stage: StageId }; output: View };
    'workflow.skills.upgrade': { input: Target; output: View };
    'workflow.confirm': {
      input: Target & Review & { gate: StageId | 'spec-review' | 'signoff' };
      output: View;
    };
    'workflow.reopen': { input: Target & Review & { stage: StageId }; output: View };
    'workflow.open': { input: Target & { path: string }; output: { opened: true } };
    'workflow.open-chat': { input: Target & { stage: StageId }; output: { opened: true } };
  }
}
