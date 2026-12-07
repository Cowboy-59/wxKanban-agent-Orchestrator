// Triage 2026-12-03 #7 (79e8c09f, cccbafc0): createspecs pasted a structured scope under
// "## Overview" (its H1 too) followed by template sections asking the author to replace them,
// wrote a fixed plan, and doubled task ids ("T001 — T001 —").
import { describe, it, expect } from 'vitest';
import { runPreflight } from '@wxkanban/preflight';
import {
	generatePlanMarkdown,
	generateSpecMarkdown,
	generateTasksMarkdown,
} from '../../core/orchestrator/command-handlers/createspecs';
import { parseTasksMd } from '../../dbpush';
import { loadSpecBundle } from '../../core/orchestrator/spec-loader';
import { mkdtempSync, mkdirSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// The shape buildscope writes (mcp-server buildScopeContent).
const SCOPE = [
	'# SCOPE-170: Catalogue Staging',
	'',
	'**Depends On**: SCOPE-137',
	'',
	'## Overview',
	'',
	'Curators stage supplier feeds and publish them to the catalogue.',
	'',
	'Curators re-key equipment data from three supplier feeds by hand, which takes two days per release.',
	'',
	'### Core Design',
	'',
	'| Element | Value |',
	'|---|---|',
	'| **Primary Actor** | Catalogue curator |',
	'| **Secondary Actors** | Tenant administrator |',
	'| **Scope Boundary** | Include staging and publishing. |',
	'',
	'## Out of Scope',
	'',
	'Exclude pricing and tenant-side editing.',
	'',
	'## Functional Requirements',
	'',
	'### FR-001 — Stage a feed',
	'',
	'The system MUST stage a CSV feed.',
	'',
	'## Data Requirements',
	'',
	'- stagedrecords table',
	'',
	'## Success Criteria',
	'',
	'- 95% of records publish within 1 day',
	'- Duplicates fall below 1%',
	'- A 500-record batch is reviewed in under 30 minutes',
	'',
	'## Constraints',
	'',
	'- Feeds arrive as CSV only.',
	'',
	'## Clarifications',
	'',
	'- Batches are approved by the curator who staged them.',
].join('\n');

const ARGS = {
	specNumber: '171',
	featureName: 'Catalogue Staging',
	scopeContent: SCOPE,
	tasks: [
		{ title: 'T001 — Stage a feed', description: 'Stage it.', priority: 'high', status: 'todo' },
		{ title: 'T002 — Publish a batch', description: 'Publish it.', priority: 'medium', status: 'done' },
	],
};

describe('createspecs spec.md from a structured scope', () => {
	const spec = generateSpecMarkdown(ARGS);

	it('has one H1 and no template text asking to be replaced', () => {
		expect(spec.match(/^# /gm)).toHaveLength(1);
		expect(spec).not.toContain('SCOPE-170: Catalogue Staging\n');
		expect(spec).not.toMatch(/Replace this|replace with/i);
	});

	it('takes each canonical section from the scope', () => {
		expect(spec).toContain('## Actors\n\n- Primary: Catalogue curator\n- Secondary: Tenant administrator');
		expect(spec).toContain('## Success Metrics\n\n- 95% of records publish within 1 day');
		expect(spec).toContain('## Scope Boundary\n\nInclude staging and publishing.');
		expect(spec).toContain('## Out of Scope\n\nExclude pricing and tenant-side editing.');
		expect(spec).toContain('## Open Questions\n\n- Batches are approved by the curator who staged them.');
		expect(spec).toContain('### FR-001 — Stage a feed');
		expect(spec).not.toContain('## Business Problem');
	});

	it('keeps the other sections verbatim, the header line too, each once', () => {
		expect(spec).toContain('**Depends On**: SCOPE-137');
		expect(spec).toContain('## Data Requirements\n\n- stagedrecords table');
		expect(spec).toContain('## Constraints\n\n- Feeds arrive as CSV only.');
		expect(spec.match(/^## Out of Scope$/gm)).toHaveLength(1);
		expect(spec).not.toContain('## Success Criteria');
		expect(spec).not.toContain('## Clarifications');
	});

	it('still passes preflight', () => {
		const result = runPreflight(spec);
		expect(result.blockingIssues).toEqual([]);
		expect(result.missingSections).toEqual([]);
	});
});

describe('createspecs plan.md and tasks.md', () => {
	it('the plan comes from the scope', () => {
		const plan = generatePlanMarkdown(ARGS);
		expect(plan).toContain('- FR-001 — Stage a feed');
		expect(plan).toContain('### Phase 1: Data model');
		expect(plan).toContain('- Feeds arrive as CSV only.');
		expect(plan).toContain('SCOPE-137');
		expect(plan).not.toContain('Core Implementation');
	});

	it('task ids are written once and both readers agree on them', () => {
		const md = generateTasksMarkdown(ARGS);
		expect(md).not.toContain('T001 — T001');
		expect(md).toContain('| T001 | Stage a feed | high | todo |');
		expect(md).toContain('### T002 — Publish a batch');

		expect(parseTasksMd(md)).toEqual([
			{ id: 'T001', title: 'Stage a feed', status: 'todo' },
			{ id: 'T002', title: 'Publish a batch', status: 'done' },
		]);

		const root = mkdtempSync(join(tmpdir(), 'createspecs-'));
		const dir = join(root, 'specs', '171-catalogue-staging');
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, 'spec.md'), generateSpecMarkdown(ARGS));
		writeFileSync(join(dir, 'tasks.md'), md);
		const bundle = loadSpecBundle(join(root, 'specs'), '171');
		expect(bundle.tasks.map((t) => [t.id, t.title, t.status])).toEqual([
			['T001', 'Stage a feed', 'todo'],
			['T002', 'Publish a batch', 'done'],
		]);
	});
});
