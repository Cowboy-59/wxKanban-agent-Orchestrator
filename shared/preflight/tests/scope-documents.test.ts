// Triage 2026-12-03 #7 (79e8c09f, cccbafc0): spec / plan / task documents derived from the scope.
import { describe, it, expect } from 'vitest';
import {
  buildPlanFromScope,
  listFunctionalRequirements,
  numberTasks,
  splitScopeSections,
  splitTaskIdPrefix,
  withScopeSyncMarker,
} from '../src/index.js';

const SCOPE = [
  '# SCOPE-170: Catalogue Staging',
  '',
  '**Source**: specs/Project-Scope/170-catalogue-staging.md',
  '**Depends On**: SCOPE-137, SPEC-151',
  '',
  '## Overview',
  '',
  'Curators stage supplier feeds and publish them.',
  '',
  'Second paragraph.',
  '',
  '## Functional Requirements',
  '',
  '### FR-001 — Stage a feed',
  '',
  '**FR-002 — Publish a batch.** The curator publishes.',
  '',
  '```md',
  '## Not a heading',
  '### FR-999 — inside a fence',
  '```',
  '',
  '## Data Requirements',
  '',
  '- stagedrecords table',
  '- publishbatches table',
  '',
  '## API Routes',
  '',
  '_Not supplied._',
  '',
  '## Constraints',
  '',
  '- Feeds arrive as CSV only.',
  '',
  '## Open Questions',
  '',
  '1. Who approves a batch?',
].join('\n');

describe('splitScopeSections', () => {
  it('takes the H1, the header lines and each ## section, ignoring fenced headings', () => {
    const split = splitScopeSections(SCOPE);
    expect(split.title).toBe('SCOPE-170: Catalogue Staging');
    expect(split.preamble).toContain('**Depends On**: SCOPE-137, SPEC-151');
    expect(split.sections.map((s) => s.heading)).toEqual([
      'Overview',
      'Functional Requirements',
      'Data Requirements',
      'API Routes',
      'Constraints',
      'Open Questions',
    ]);
    expect(split.sections[1].body).toContain('## Not a heading');
  });

  it('drops a leading scope-sync marker', () => {
    const split = splitScopeSections(withScopeSyncMarker(SCOPE, 'a'.repeat(64), '2026-12-06T00:00:00Z'));
    expect(split.title).toBe('SCOPE-170: Catalogue Staging');
    expect(split.preamble).not.toMatch(/wxkanban|sync/i);
  });
});

describe('task ids', () => {
  it('splits the forms authors use', () => {
    expect(splitTaskIdPrefix('T001 — Stage a feed')).toEqual({ id: 'T001', title: 'Stage a feed' });
    expect(splitTaskIdPrefix('T012: Publish')).toEqual({ id: 'T012', title: 'Publish' });
    expect(splitTaskIdPrefix('**T003** Review')).toEqual({ id: 'T003', title: 'Review' });
    expect(splitTaskIdPrefix('Tune the cache')).toEqual({ title: 'Tune the cache' });
  });

  it('keeps ids when every title has one, else numbers from T001 — never doubles', () => {
    expect(numberTasks([{ title: 'T005 — A' }, { title: 'T006 — B' }]).map((t) => `${t.id} ${t.title}`)).toEqual([
      'T005 A',
      'T006 B',
    ]);
    expect(numberTasks([{ title: 'T005 — A' }, { title: 'B' }]).map((t) => `${t.id} ${t.title}`)).toEqual([
      'T001 A',
      'T002 B',
    ]);
    expect(numberTasks([{ title: 'T001 — A' }, { title: 'T001 — B' }]).map((t) => t.id)).toEqual(['T001', 'T002']);
  });
});

describe('buildPlanFromScope', () => {
  const plan = buildPlanFromScope({
    specNumber: '171',
    featureName: 'Catalogue Staging',
    scopeContent: SCOPE,
    tasks: [{ title: 'T001 — Stage a feed' }, { title: 'T002 — Publish a batch' }],
  });

  it('lists the FRs in both forms, not fenced ones', () => {
    expect(listFunctionalRequirements(SCOPE)).toEqual(['FR-001 — Stage a feed', 'FR-002 — Publish a batch']);
    expect(plan).toContain('- FR-001 — Stage a feed');
    expect(plan).not.toContain('FR-999');
  });

  it('summary is the first Overview paragraph', () => {
    expect(plan).toContain('## Summary\n\nCurators stage supplier feeds and publish them.\n');
    expect(plan).not.toContain('Second paragraph');
  });

  it('phases come only from sections the scope filled in', () => {
    expect(plan).toContain('### Phase 1: Data model');
    expect(plan).toContain('- stagedrecords table');
    expect(plan).not.toContain('Phase 2: API');
    expect(plan).not.toMatch(/Phase \d: Setup|Core Implementation/);
  });

  it('tasks once each, constraints and questions from the scope, depends-on carried', () => {
    expect(plan).toContain('- T001 — Stage a feed\n- T002 — Publish a batch');
    expect(plan).not.toContain('T001 — T001');
    expect(plan).toContain('- Feeds arrive as CSV only.');
    expect(plan).toContain('- Open question: Who approves a batch?');
    expect(plan).not.toContain('_None at this time._');
    expect(plan).toContain('## Dependencies\n\nSCOPE-137, SPEC-151');
  });

  it('is deterministic without a date; a date is written when given', () => {
    const again = buildPlanFromScope({ specNumber: '171', featureName: 'Catalogue Staging', scopeContent: SCOPE, tasks: [{ title: 'T001 — Stage a feed' }, { title: 'T002 — Publish a batch' }] });
    expect(again).toBe(plan);
    expect(plan).not.toContain('**Date**');
    expect(buildPlanFromScope({ specNumber: '1', featureName: 'X', scopeContent: SCOPE, date: '2026-12-06' })).toContain('**Date**: 2026-12-06');
  });

  it('a bare scope says what it lacks instead of inventing it', () => {
    const bare = buildPlanFromScope({ specNumber: '1', featureName: 'X', scopeContent: 'Just a paragraph.' });
    expect(bare).toContain('_The scope names no FR-NNN requirements; see spec.md._');
    expect(bare).toContain('### Phase 1: Implementation');
    expect(bare).toContain('_None recorded in the scope._');
    expect(bare).toContain('_The scope has no **Depends On** line._');
  });
});
