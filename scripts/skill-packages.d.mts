export type SkillLock = {
  version: string;
  digest: string;
  path?: string;
  repository?: string;
  commit?: string;
  externalReferences?: string[];
};
export type SkillEntry = {
  distribution: 'bundled' | 'public' | 'team';
  license: string;
  compatibility: string;
  entries?: string[];
  requires?: string[];
};
export type SkillManifest = {
  catalog: Record<string, SkillEntry>;
  lock: Record<string, SkillLock>;
  roles: Record<string, Record<string, {
    requiredSkills: string[];
    requiredTools: string[];
    when?: Record<string, unknown>;
  }[]>>;
};
export type InstalledSkill = { id: string; version: string; digest: string; entry: string };

export const pluginRoot: string;
export function hash(value: string | Buffer): string;
export function pluginManifest(): Promise<SkillManifest>;
export function archiveManifest(stateRoot: string, manifest: SkillManifest): Promise<string>;
export function readManifest(stateRoot: string, digest: string): Promise<SkillManifest>;
export function resolveDependencies(
  manifest: SkillManifest, role: string, stage: string,
  conditions: Record<string, unknown>, additional?: string[],
): { ids: string[]; tools: string[] };
export function activeLocks(stateRoot: string): Promise<Record<string, SkillLock>>;
export function lockFor(manifest: SkillManifest, id: string, installed: Record<string, SkillLock>): SkillLock | undefined;
export function managedSkill(stateRoot: string, manifest: SkillManifest, id: string, lock: SkillLock): Promise<InstalledSkill>;
export function installPackage(stateRoot: string, manifest: SkillManifest, id: string, lock: SkillLock): Promise<InstalledSkill>;
