import fs from 'fs';
import path from 'path';

import type { AgentGroup } from '../../shared/types.js';
import { learningInstall } from './host-context.js';
import { LEARNING_MOVES } from '../../shared/contracts/shared/learning-vocabulary.js';
import type { LearningDomainAdapter, LearningMove } from './types.js';

const MOVE_SET = new Set<string>(LEARNING_MOVES);

function stringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string');
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function validateLearningDomainAdapter(value: unknown): LearningDomainAdapter {
  if (!record(value)) throw new Error('learning-domain.json must contain an object');
  const requiredStrings = ['id', 'adapter_version', 'label', 'anchor_goal'] as const;
  for (const key of requiredStrings) {
    if (typeof value[key] !== 'string' || value[key].length === 0) {
      throw new Error(`learning-domain.json requires non-empty ${key}`);
    }
  }
  if (value.schema_version !== 1) throw new Error('learning-domain.json schema_version must be 1');
  if (
    value.course_plan_mode !== undefined &&
    value.course_plan_mode !== 'static' &&
    value.course_plan_mode !== 'runtime'
  ) {
    throw new Error('learning-domain.json course_plan_mode must be static or runtime');
  }
  if (!record(value.learner_profile)) throw new Error('learning-domain.json learner_profile must be an object');
  if (!record(value.concept_graph)) throw new Error('learning-domain.json concept_graph must be an object');
  for (const key of ['competence_model', 'misconception_library', 'activity_generators'] as const) {
    if (!Array.isArray(value[key])) throw new Error(`learning-domain.json ${key} must be an array`);
  }
  for (const key of [
    'knowledge_types',
    'representation_rules',
    'evidence_rules',
    'epistemic_rules',
    'safety_boundaries',
  ] as const) {
    if (!stringArray(value[key])) throw new Error(`learning-domain.json ${key} must be a string array`);
  }
  if (value.course_design !== undefined) {
    if (!record(value.course_design)) throw new Error('learning-domain.json course_design must be an object');
    for (const key of ['outcomes', 'main_path'] as const) {
      const entries = value.course_design[key];
      if (
        !Array.isArray(entries) ||
        entries.some(
          (entry) => !record(entry) || typeof entry.id !== 'string' || !/^[A-Za-z0-9_.-]{1,64}$/.test(entry.id),
        )
      ) {
        throw new Error(`learning-domain.json course_design.${key} must contain records with safe ids`);
      }
      const ids = entries.map((entry) => (entry as Record<string, unknown>).id);
      if (new Set(ids).size !== ids.length) {
        throw new Error(`learning-domain.json course_design.${key} ids must be unique`);
      }
    }
    for (const key of ['navigation_rules', 'assessment_rules'] as const) {
      if (!stringArray(value.course_design[key])) {
        throw new Error(`learning-domain.json course_design.${key} must be a string array`);
      }
    }
    if (value.course_design.formula_policy !== undefined && typeof value.course_design.formula_policy !== 'string') {
      throw new Error('learning-domain.json course_design.formula_policy must be a string');
    }
  }
  const initial = value.initial_frontier;
  if (initial !== undefined && !record(initial)) {
    throw new Error('learning-domain.json initial_frontier must be an object');
  }
  if (initial && Array.isArray(initial.next_move_candidates)) {
    const invalid = initial.next_move_candidates.find((move) => typeof move !== 'string' || !MOVE_SET.has(move));
    if (invalid) throw new Error(`learning-domain.json contains unknown learning move: ${String(invalid)}`);
  }
  return value as unknown as LearningDomainAdapter;
}

export function loadLearningDomainAdapter(group: AgentGroup): LearningDomainAdapter | null {
  const groupFile = path.resolve(learningInstall.get().groupsDir, group.folder, 'learning-domain.json');
  const installedFile = path.resolve(process.cwd(), 'config', 'learning-domains', `${group.id}.json`);
  const file = fs.existsSync(groupFile) ? groupFile : installedFile;
  if (!fs.existsSync(file)) return null;
  return validateLearningDomainAdapter(JSON.parse(fs.readFileSync(file, 'utf8')));
}

export function isLearningMove(value: unknown): value is LearningMove {
  return typeof value === 'string' && MOVE_SET.has(value);
}
