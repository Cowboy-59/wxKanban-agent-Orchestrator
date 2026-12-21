// createSpecs command handler — Spec 019 R6a compliant.
// Accepts already-generated content (scope text + task list) from the user's
// editor AI and writes specs/NNN-<slug>/{spec,plan,tasks,tests,quickstart,...}.md.
// No AI call inside this handler — the editor AI does all generation.
import * as fs from 'fs-extra';
import * as path from 'path';
import { readFileSync } from 'fs';
import {
	addImplementedBy,
	buildPlanFromScope,
	extractCoreDesignValue,
	findScopeSection,
	numberTasks,
	scopeNumberOf,
	splitScopeSections,
	type ScopeSection,
} from '@wxkanban/preflight';
import { AuditRecord } from '../../schemas/artifacts';

export interface CreateSpecsArgs {
	specNumber: string;
	featureName: string;
	scopeContent: string;
	phase?: string;
	priority?: string;
	tasks?: Array<{ title: string; description: string; priority?: string; status?: string }>;
	generateLifecycle?: boolean;
	generateTests?: boolean;
	user?: string;
}

// Spec 019 R6a — proposal source resolution (matches implement.ts pattern).
// CLI: `--input <path>` reads JSON; `--input -` reads stdin; `--print-prompt`
// emits a prompt for the user's editor AI without writing anything.
export interface CreateSpecsOptions {
	inputPath?: string;
	proposalJson?: string;
	printPromptOnly?: boolean;
	// Direct args from existing callers (CLI flags, MCP tool, run-createspecs script).
	args?: CreateSpecsArgs;
}

// The prompt the editor AI is asked to produce JSON for, when called with
// `--print-prompt`. Mirrors the user-prompt shape implement.ts emits.
function buildCreateSpecsPrompt(): { systemPrompt: string; userPrompt: string } {
	const systemPrompt = `You are the wxKanban specs-generation agent.
You produce the structured input that the kit's createspecs handler will turn into
specs/NNN-<slug>/{spec,plan,tasks,tests,quickstart,checklists/requirements}.md files.

Hard rules:
- Output ONLY a JSON object. No prose, no markdown fences, no explanation.
- JSON shape (CreateSpecsArgs):
  {
    "specNumber": "NNN",                        // three-digit, next free under specs/
    "featureName": "<title-case feature name>",
    "scopeContent": "<the FULL scope markdown — see the required headings below, NOT just an Overview body>",
    "phase": "design",                          // or implementation/qaTesting/...
    "priority": "low" | "medium" | "high",
    "tasks": [
      {
        "title": "<short imperative>",
        "description": "<one-paragraph task spec>",
        "priority": "low" | "medium" | "high",
        "status": "todo"
      }
    ],
    "generateLifecycle": true,
    "generateTests": true
  }
- scopeContent is scored by the same preflight gate as project.validatescope (SCOPE-135 FR-008),
  so a scope that passes validatescope passes create_specs. The gate needs: a business problem
  ("## Business Problem", or else the "## Overview" text); a primary and a secondary actor
  ("## Actors" with "Primary:" / "Secondary:" lines, or "Primary Actor" / "Secondary Actors" rows
  in a Core Design table); three or more measurable metrics under "## Success Metrics" or
  "## Success Criteria"; what is included ("## Scope Boundary", or a Core Design "Scope Boundary"
  row); what is excluded ("## Out of Scope", or that same row); and no TODO / TBD / NEEDS
  CLARIFICATION markers. Include "## Overview" and "## Open Questions" too: neither blocks alone,
  but each one missing lowers the score, and the gate also requires a score of 80 or more.
- specNumber MUST be three digits with leading zeros.
- featureName should match the title used in the parent Project-Scope file (if any).
- tasks SHOULD cover the main functional requirements; each task description should be
  detailed enough that an implement-handler proposal can be derived from it without
  re-reading the full spec.`;
	const userPrompt = `Produce a CreateSpecsArgs JSON object for the scope currently
under review in this conversation. Use the Project-Scope file (under
specs/Project-Scope/) as the source for featureName + scopeContent. Include 4–8
tasks unless the spec is unusually small/large.`;
	return { systemPrompt, userPrompt };
}

export interface CreateSpecsHandlerResult {
	exitCode: 0 | 1 | 2 | 3;
	message: string;
	result?: Record<string, unknown>;
	audit?: AuditRecord;
	prompt?: { systemPrompt: string; userPrompt: string };
}

export class CreateSpecsError extends Error {
	constructor(public readonly exitCode: 1 | 2 | 3, message: string) {
		super(message);
		this.name = 'CreateSpecsError';
	}
}

function parseCreateSpecsArgs(raw: string): CreateSpecsArgs {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (err) {
		throw new CreateSpecsError(3, `--input JSON is not valid: ${(err as Error).message}`);
	}
	if (!parsed || typeof parsed !== 'object') {
		throw new CreateSpecsError(3, '--input must be a JSON object (CreateSpecsArgs shape)');
	}
	const obj = parsed as Record<string, unknown>;
	if (typeof obj['specNumber'] !== 'string') {
		throw new CreateSpecsError(3, '--input missing string `specNumber`');
	}
	if (typeof obj['featureName'] !== 'string') {
		throw new CreateSpecsError(3, '--input missing string `featureName`');
	}
	if (typeof obj['scopeContent'] !== 'string') {
		throw new CreateSpecsError(3, '--input missing string `scopeContent`');
	}
	return obj as unknown as CreateSpecsArgs;
}

// Spec 019 R6a — orchestrating entry point used by CLI / MCP dispatch.
// Resolves args from one of: direct .args, --input path, --input -, stdin,
// or returns the prompt when printPromptOnly is set.
export async function runCreateSpecsCommand(
	options: CreateSpecsOptions,
	projectRoot: string = process.cwd(),
): Promise<CreateSpecsHandlerResult> {
	if (options.printPromptOnly) {
		return {
			exitCode: 0,
			message: 'createspecs — prompt only (no input written)',
			prompt: buildCreateSpecsPrompt(),
		};
	}

	let args: CreateSpecsArgs;
	if (options.args) {
		args = options.args;
	} else if (typeof options.proposalJson === 'string') {
		args = parseCreateSpecsArgs(options.proposalJson);
	} else if (options.inputPath) {
		let raw: string;
		try {
			raw =
				options.inputPath === '-'
					? readFileSync(0, 'utf-8')
					: readFileSync(path.resolve(projectRoot, options.inputPath), 'utf-8');
		} catch (err) {
			throw new CreateSpecsError(
				2,
				`Cannot read --input ${options.inputPath}: ${(err as Error).message}`,
			);
		}
		args = parseCreateSpecsArgs(raw);
	} else {
		throw new CreateSpecsError(
			2,
			'createspecs requires --input <path> (or --input - for stdin), or --print-prompt to emit the prompt for your editor AI. The kit does not generate spec content itself (Spec 019 R6a).',
		);
	}

	const { result, audit } = await handleCreateSpecs(args);
	const filesCreated = (result['filesCreated'] as string[] | undefined) ?? [];
	return {
		exitCode: 0,
		message: `createspecs ${args.specNumber} — wrote ${filesCreated.length} file(s)`,
		result,
		audit,
	};
}

interface CreateSpecsResult {
	specNumber: string;
	featureName: string;
	specDir: string;
	filesCreated: string[];
	tasksCreated: number;
	testsGenerated: boolean;
	lifecycleGenerated: boolean;
}

// --- Phase 0: Capture Start Event ---

function logPhase(phase: string, message: string): void {
	console.log(`  [Phase ${phase}] ${message}`);
}

// --- Generate spec.md ---

// [SCOPE 029 / T009] BEGIN — generateSpecMarkdown (canonical preflight-passing template)
//
// Spec 029 / FR-015 — template emits explicit `##` headings in the canonical
// order: Overview → Business Problem → Actors → Success Metrics →
// Scope Boundary → Out of Scope → Open Questions → Functional Requirements.
//
// FR-015a — the Actors section uses `- Primary:` / `- Secondary:` line
// labels (regex-matched by `extractActorValue()`); the bold-em-dash form
// `**Primary actor — Name**` does NOT match and fails the preflight even
// when the heading exists.
//
// FR-016 — each section has placeholder content sufficient to clear the
// preflight content checks (no TODO/TBD markers, >= 20 chars, not exact
// DEFAULT_SCOPE_CONTENT strings; metrics include digits to pass
// isMeasurableMetric). A freshly templated scope passes runPreflight() on
// first generation. Authors then edit each section in place.
//
// Exported so the T014 CI guard can render the template and feed it to
// runPreflight() without invoking the full handler.
//
// Triage 2026-12-03 #7 (79e8c09f): a structured scope (one with `## ` sections, which is what
// buildscope writes) was pasted whole under `## Overview`, its own H1 included, and followed by
// the placeholder sections below, so spec.md carried both the real content and template text
// asking the author to replace it. Each canonical section is now taken from the scope when the
// scope has it; a placeholder is written only for a section the scope lacks, and the scope's
// other sections follow verbatim. A bare paragraph (no `## ` sections) keeps the template.
export function generateSpecMarkdown(args: CreateSpecsArgs): string {
	const split = splitScopeSections(args.scopeContent);
	if (split.sections.length > 0) return composeSpecFromScope(args, split);
	return templatedSpecMarkdown(args);
}

const PLACEHOLDER = {
	businessProblem:
		'Describe the concrete customer or operator pain point this scope solves. Replace this paragraph with specific language describing the current friction, the desired outcome, and why this work is being prioritized now.',
	actors:
		'- Primary: Operator who initiates this workflow as part of their daily responsibilities and depends on the result for downstream decisions.\n- Secondary: Reviewing engineer, dependent service, or stakeholder who consumes or validates the output produced by this scope.',
	successMetrics:
		'1. Outcome 1 — replace with a concrete target that includes a number, percentage, or timing threshold (e.g., "Reduce X by 30%" or "Complete Y within 2 minutes").\n2. Outcome 2 — replace with a second measurable metric covering reliability, throughput, or operator-visible behavior.\n3. Outcome 3 — replace with a third measurable metric covering correctness, audit, or downstream impact.',
	scopeBoundary:
		'This scope covers the specific files, modules, or workflows listed here. Replace this paragraph with the concrete set of code surfaces, screens, or APIs that this iteration changes. Reference paths where helpful.',
	outOfScope:
		'Items deliberately deferred to future scopes. Replace this paragraph with the concrete list of things this iteration does NOT change, including any cross-cutting concerns (publishing, migration, UI polish) that need their own scope.',
	openQuestions:
		'None at this time. Add open questions as they arise during scope review; resolve each one with a written decision before promoting the scope.',
	functionalRequirements:
		'### FR-001 — Replace with first requirement title\n\nDescribe the requirement in concrete behavioral terms. The system MUST do something specific, observable, and testable.\n\n**Acceptance Criteria**:\n- [ ] criterion 1 — what the operator can do\n- [ ] criterion 2 — what the system persists or exposes',
};

function phaseFooter(args: CreateSpecsArgs): string {
	const phase = args.phase || 'design';
	return `## Phase\n\n**Current Phase**: ${phase}\n**Priority**: ${args.priority || 'medium'}\n\n## Status\n\n- **Date**: ${new Date().toISOString().split('T')[0]}\n- **Phase**: ${phase}\n`;
}

function composeSpecFromScope(args: CreateSpecsArgs, split: ReturnType<typeof splitScopeSections>): string {
	const used = new Set<ScopeSection>();
	// First unused section whose heading starts with one of the names (case-insensitive), in the
	// order the names are given: `take('Success Metrics', 'Success Criteria')` prefers the first.
	const take = (...names: string[]): ScopeSection | undefined => {
		for (const name of names) {
			const found = findScopeSection({ ...split, sections: split.sections.filter((s) => !used.has(s)) }, [name]);
			if (found) {
				used.add(found);
				return found;
			}
		}
		return undefined;
	};
	const whole = args.scopeContent;
	const parts: string[] = [`# Spec ${args.specNumber}: ${args.featureName}`, ''];
	if (split.preamble) parts.push(split.preamble, '');
	const write = (heading: string, body: string): void => {
		parts.push(`## ${heading}`, '', body.trim(), '');
	};

	const overview = take('Overview');
	if (overview) write('Overview', overview.body);

	// The gate reads the Overview as the business problem when there is no section of its own, so a
	// scope that states its problem in the Overview gets no placeholder for it.
	const problem = take('Business Problem');
	if (problem) write('Business Problem', problem.body);
	else if (!overview) write('Business Problem', PLACEHOLDER.businessProblem);

	const actors = take('Actors');
	const primary = extractCoreDesignValue(whole, 'Primary Actor');
	const secondary = extractCoreDesignValue(whole, 'Secondary Actors') || extractCoreDesignValue(whole, 'Secondary Actor');
	if (actors) write('Actors', actors.body);
	else if (primary && secondary) write('Actors', `- Primary: ${primary}\n- Secondary: ${secondary}`);
	else write('Actors', PLACEHOLDER.actors);

	const metrics = take('Success Metrics', 'Success Criteria');
	write('Success Metrics', metrics ? metrics.body : PLACEHOLDER.successMetrics);

	const boundary = take('Scope Boundary');
	const boundaryRow = extractCoreDesignValue(whole, 'Scope Boundary');
	write('Scope Boundary', boundary ? boundary.body : boundaryRow || PLACEHOLDER.scopeBoundary);

	const outOfScope = take('Out of Scope');
	write('Out of Scope', outOfScope ? outOfScope.body : PLACEHOLDER.outOfScope);

	const questions = take('Open Questions', 'Clarifications');
	write('Open Questions', questions ? questions.body : PLACEHOLDER.openQuestions);

	const requirements = take('Functional Requirements');
	write('Functional Requirements', requirements ? requirements.body : PLACEHOLDER.functionalRequirements);

	for (const section of split.sections) {
		if (used.has(section) || section.body.trim() === '') continue;
		write(section.heading, section.body);
	}

	parts.push(phaseFooter(args));
	return parts.join('\n');
}

function templatedSpecMarkdown(args: CreateSpecsArgs): string {
	const today = new Date().toISOString().split('T')[0];
	const phase = args.phase || 'design';
	const priority = args.priority || 'medium';
	return `# Spec ${args.specNumber}: ${args.featureName}

## Overview

${args.scopeContent}

## Business Problem

Describe the concrete customer or operator pain point this scope solves. Replace this paragraph with specific language describing the current friction, the desired outcome, and why this work is being prioritized now.

## Actors

- Primary: Operator who initiates this workflow as part of their daily responsibilities and depends on the result for downstream decisions.
- Secondary: Reviewing engineer, dependent service, or stakeholder who consumes or validates the output produced by this scope.

## Success Metrics

1. Outcome 1 — replace with a concrete target that includes a number, percentage, or timing threshold (e.g., "Reduce X by 30%" or "Complete Y within 2 minutes").
2. Outcome 2 — replace with a second measurable metric covering reliability, throughput, or operator-visible behavior.
3. Outcome 3 — replace with a third measurable metric covering correctness, audit, or downstream impact.

## Scope Boundary

This scope covers the specific files, modules, or workflows listed here. Replace this paragraph with the concrete set of code surfaces, screens, or APIs that this iteration changes. Reference paths where helpful.

## Out of Scope

Items deliberately deferred to future scopes. Replace this paragraph with the concrete list of things this iteration does NOT change, including any cross-cutting concerns (publishing, migration, UI polish) that need their own scope.

## Open Questions

None at this time. Add open questions as they arise during scope review; resolve each one with a written decision before promoting the scope.

## Functional Requirements

### FR-001 — Replace with first requirement title

Describe the requirement in concrete behavioral terms. The system MUST do something specific, observable, and testable.

**Acceptance Criteria**:
- [ ] criterion 1 — what the operator can do
- [ ] criterion 2 — what the system persists or exposes

## Phase

**Current Phase**: ${phase}
**Priority**: ${priority}

## Status

- **Date**: ${today}
- **Phase**: ${phase}
`;
}
// [SCOPE 029 / T009] END

// --- Generate plan.md ---

// Triage 2026-12-03 #7 (cccbafc0): the plan was a fixed three-phase template with "Known Issues:
// None" whatever the scope said. It is now derived from the scope by the builder the hosted
// create_specs also uses, so both write the same plan.
export function generatePlanMarkdown(args: CreateSpecsArgs): string {
	return buildPlanFromScope({
		specNumber: args.specNumber,
		featureName: args.featureName,
		scopeContent: args.scopeContent,
		tasks: args.tasks,
		date: new Date().toISOString().split('T')[0],
	});
}

// --- Generate tasks.md ---

export function generateTasksMarkdown(args: CreateSpecsArgs): string {
	const lines: string[] = [];
	lines.push(`# Task Breakdown: ${args.featureName}`);
	lines.push('');
	lines.push(`**Feature**: ${args.featureName}`);
	lines.push(`**Spec**: ${args.specNumber}`);
	lines.push(`**Date Generated**: ${new Date().toISOString().split('T')[0]}`);
	lines.push(`**Spec**: [spec.md](spec.md) | **Plan**: [plan.md](plan.md)`);
	lines.push('');
	lines.push('---');
	lines.push('');

	if (args.tasks && args.tasks.length > 0) {
		// Triage 2026-12-03 #7 (79e8c09f): titles that already began "T001 — " came out as
		// "T001 — T001 — ...", and the table row carried no id, so the kit's own spec-loader could
		// not read it. Ids come from numberTasks: one per task, never written twice. The id sits in
		// the `#` column so the Task cell, which dbpush stores as the task's name, is the bare title.
		const numbered = numberTasks(args.tasks);
		lines.push('## Tasks');
		lines.push('');
		lines.push('| # | Task | Priority | Status |');
		lines.push('|---|------|----------|--------|');
		numbered.forEach(({ id, title, task }) => {
			lines.push(`| ${id} | ${title} | ${task.priority || 'medium'} | ${task.status || 'todo'} |`);
		});
		lines.push('');
		lines.push('## Task Details');
		lines.push('');
		numbered.forEach(({ id, title, task }) => {
			lines.push(`### ${id} — ${title}`);
			lines.push('');
			lines.push(task.description);
			lines.push('');
		});
	} else {
		lines.push('## Tasks');
		lines.push('');
		lines.push('_No tasks generated yet. Add tasks based on spec requirements._');
		lines.push('');
	}

	return lines.join('\n');
}

// --- Generate tests.md ---

function generateTestsMarkdown(args: CreateSpecsArgs): string {
	const lines: string[] = [];
	lines.push(`# Test Plan: ${args.featureName}`);
	lines.push('');
	lines.push(`**Spec Number**: ${args.specNumber}`);
	lines.push(`**Date Generated**: ${new Date().toISOString().split('T')[0]}`);
	lines.push(`**Spec**: [spec.md](spec.md) | **Tasks**: [tasks.md](tasks.md)`);
	lines.push('');
	lines.push('---');
	lines.push('');
	lines.push('## Test Strategy');
	lines.push('');
	lines.push('| Layer | Framework | Coverage Target |');
	lines.push('|-------|-----------|-----------------|');
	lines.push('| Unit | Vitest | Core logic, services, utilities |');
	lines.push('| Integration | Vitest + Supertest | API endpoints, DB operations |');
	lines.push('| E2E | Playwright | User workflows, critical paths |');
	lines.push('');
	lines.push('---');
	lines.push('');
	lines.push('## Unit Tests');
	lines.push('');

	// Generate test cases from tasks if available
	if (args.tasks && args.tasks.length > 0) {
		args.tasks.forEach((t, i) => {
			lines.push(`### UT-${String(i + 1).padStart(3, '0')} — ${t.title}`);
			lines.push('');
			lines.push(`**Linked Task**: T${String(i + 1).padStart(3, '0')}`);
			lines.push(`**Status**: pending`);
			lines.push('');
			lines.push('| # | Test Case | Expected | Status |');
			lines.push('|---|-----------|----------|--------|');
			lines.push(`| 1 | ${t.title} — happy path | Success response | pending |`);
			lines.push(`| 2 | ${t.title} — validation error | Error with details | pending |`);
			lines.push(`| 3 | ${t.title} — edge case | Graceful handling | pending |`);
			lines.push('');
		});
	} else {
		lines.push('_Generate tasks first, then test cases will be derived from them._');
		lines.push('');
	}

	lines.push('## Integration Tests');
	lines.push('');
	lines.push('| # | Scenario | Endpoint/Flow | Expected | Status |');
	lines.push('|---|----------|--------------|----------|--------|');
	lines.push(`| 1 | Full ${args.featureName} workflow | End-to-end | All steps succeed | pending |`);
	lines.push(`| 2 | Error handling | Error paths | Proper error responses | pending |`);
	lines.push(`| 3 | Auth/permissions | Protected routes | 401/403 as expected | pending |`);
	lines.push('');
	lines.push('## E2E Tests');
	lines.push('');
	lines.push('| # | User Story | Steps | Expected | Status |');
	lines.push('|---|-----------|-------|----------|--------|');
	lines.push(`| 1 | Primary flow | User completes ${args.featureName} | Success | pending |`);
	lines.push(`| 2 | Error recovery | User encounters and recovers from error | Guided recovery | pending |`);
	lines.push('');
	lines.push('## Test Automation');
	lines.push('');
	lines.push('```bash');
	lines.push('# Run unit tests');
	lines.push('npm run test');
	lines.push('');
	lines.push('# Run integration tests');
	lines.push('npm run test:integration');
	lines.push('');
	lines.push('# Run E2E tests');
	lines.push('npm run test:e2e');
	lines.push('```');
	lines.push('');
	lines.push('## Coverage Requirements');
	lines.push('');
	lines.push('- Unit test coverage: >= 80%');
	lines.push('- All acceptance criteria from spec must have at least one test');
	lines.push('- All API endpoints must have integration tests');
	lines.push('- Critical user flows must have E2E tests');
	lines.push('');

	return lines.join('\n');
}

// --- Generate lifecycle.json ---

function generateLifecycleJson(args: CreateSpecsArgs): string {
	return JSON.stringify({
		specNumber: args.specNumber,
		featureName: args.featureName,
		phase: args.phase || 'design',
		priority: args.priority || 'medium',
		progress: {
			tasksTotal: args.tasks?.length || 0,
			tasksCompleted: 0,
			percentage: 0,
		},
		timeline: {
			created: new Date().toISOString(),
			phaseStarted: new Date().toISOString(),
		},
	}, null, 2);
}

// --- Generate quickstart.md ---

function generateQuickstartMarkdown(args: CreateSpecsArgs): string {
	return `# Quickstart: ${args.featureName}

**Spec Number**: ${args.specNumber}

## Setup

1. Review the spec: \`specs/${args.specNumber}-${args.featureName.toLowerCase().replace(/\s+/g, '-')}/spec.md\`
2. Review the plan: \`plan.md\`
3. Review tasks: \`tasks.md\`
4. Review tests: \`tests.md\`

## Development

1. Pick a task from \`tasks.md\`
2. Implement the feature
3. Write tests per \`tests.md\`
4. Run tests: \`npm run test\`
5. Mark task done: \`/task-done <task-id>\`

## Verification

1. Run \`/scope-validate ${args.specNumber}\` to check spec quality
2. Run tests to verify implementation
3. Review test coverage against \`tests.md\` requirements
`;
}

// --- Generate checklists/requirements.md ---

function generateChecklistMarkdown(args: CreateSpecsArgs): string {
	return `# Requirements Checklist: ${args.featureName}

**Spec Number**: ${args.specNumber}
**Created**: ${new Date().toISOString().split('T')[0]}

---

## Specification Quality

- [ ] Spec.md reviewed and complete
- [ ] Plan.md has clear implementation phases
- [ ] Tasks.md generated with all work items
- [ ] Tests.md has test cases for all tasks
- [ ] Lifecycle.json tracking initialized

## Implementation Readiness

- [ ] All dependencies identified
- [ ] No blocking issues
- [ ] Ready for implementation phase

## Test Coverage

- [ ] Unit tests defined for all tasks
- [ ] Integration tests defined for workflows
- [ ] E2E tests defined for user stories
`;
}

// Triage db914315: the scope document gains an `Implemented By` back-reference to the new SPEC
// folder. Looks for specs/Project-Scope/<scope number>-*.md (a file, not the same-named folder);
// no file, no scope number, or nothing to change is a quiet no-op. Returns the path it rewrote.
export async function linkScopeToSpec(args: CreateSpecsArgs, dirName: string, specsRoot = 'specs'): Promise<string | undefined> {
	const scopeNumber = scopeNumberOf(args.scopeContent);
	if (!scopeNumber) return undefined;
	const scopeDir = path.join(specsRoot, 'Project-Scope');
	if (!(await fs.pathExists(scopeDir))) return undefined;
	const names = (await fs.readdir(scopeDir))
		.filter((n) => n.endsWith('.md') && new RegExp(`^${scopeNumber}(?!\\d)`).test(n))
		.sort();
	if (names.length === 0) return undefined;
	const scopePath = path.join(scopeDir, names[0]);
	const before = await fs.readFile(scopePath, 'utf8');
	const after = addImplementedBy(before, args.specNumber, dirName);
	if (after === before) return undefined;
	await fs.writeFile(scopePath, after);
	return scopePath;
}

// --- Main Entry Point ---

export async function handleCreateSpecs(args: CreateSpecsArgs): Promise<{ result: Record<string, unknown>; audit: AuditRecord }> {
	const start = new Date();
	const generateTests = args.generateTests !== false; // default true
	const generateLifecycle = args.generateLifecycle !== false; // default true

	console.log(`\ncreatSpecs Report (MCP Project Hub — project.create_specs)`);
	console.log(`===========================================================`);
	console.log(`Spec Number:  ${args.specNumber}`);
	console.log(`Feature:      ${args.featureName}`);
	console.log(`Phase:        ${args.phase || 'design'}\n`);

	// Determine spec directory name
	const dirName = `${args.specNumber}-${args.featureName.toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, '')}`;
	const specDir = path.join('specs', dirName);
	await fs.ensureDir(specDir);

	const filesCreated: string[] = [];

	// Phase 0: Capture Start Event
	logPhase('0', 'Capturing pipeline start event');

	// Phase 1-3: Specify, Clarify, Plan
	logPhase('1-3', 'Processing scope content');

	// Phase 4: Create Documents
	logPhase('4', 'Creating documents');

	const specPath = path.join(specDir, 'spec.md');
	await fs.writeFile(specPath, generateSpecMarkdown(args));
	filesCreated.push(specPath);
	console.log(`  ✅ spec.md — "Spec ${args.specNumber}: ${args.featureName}"`);

	const linkedScope = await linkScopeToSpec(args, dirName);
	if (linkedScope) console.log(`  ✅ ${linkedScope} — Implemented By SPEC-${args.specNumber}`);

	const planPath = path.join(specDir, 'plan.md');
	await fs.writeFile(planPath, generatePlanMarkdown(args));
	filesCreated.push(planPath);
	console.log(`  ✅ plan.md — "Plan: ${args.featureName}"`);

	// Phase 5: Create Tasks
	logPhase('5', 'Creating tasks');

	const tasksPath = path.join(specDir, 'tasks.md');
	await fs.writeFile(tasksPath, generateTasksMarkdown(args));
	filesCreated.push(tasksPath);
	console.log(`  ✅ tasks.md — ${args.tasks?.length || 0} tasks created`);

	// Phase 5.5: Generate Tests (NEW — tests.md for every spec)
	logPhase('5.5', 'Generating test plan');

	if (generateTests) {
		const testsPath = path.join(specDir, 'tests.md');
		await fs.writeFile(testsPath, generateTestsMarkdown(args));
		filesCreated.push(testsPath);
		console.log(`  ✅ tests.md — Test plan generated with ${(args.tasks?.length || 0) * 3} test cases`);
	}

	// Phase 6: Generate Lifecycle
	logPhase('6', 'Generating lifecycle');

	let lifecycleGenerated = false;
	if (generateLifecycle) {
		const lifecyclePath = path.join(specDir, 'lifecycle.json');
		await fs.writeFile(lifecyclePath, generateLifecycleJson(args));
		filesCreated.push(lifecyclePath);
		lifecycleGenerated = true;
		console.log(`  ✅ lifecycle.json — Phase tracking initialized`);
	}

	// Generate quickstart
	const quickstartPath = path.join(specDir, 'quickstart.md');
	await fs.writeFile(quickstartPath, generateQuickstartMarkdown(args));
	filesCreated.push(quickstartPath);
	console.log(`  ✅ quickstart.md — Developer quickstart`);

	// Generate checklist
	const checklistDir = path.join(specDir, 'checklists');
	await fs.ensureDir(checklistDir);
	const checklistPath = path.join(checklistDir, 'requirements.md');
	await fs.writeFile(checklistPath, generateChecklistMarkdown(args));
	filesCreated.push(checklistPath);
	console.log(`  ✅ checklists/requirements.md — Quality checklist`);

	// Phase 7: Capture Completion
	logPhase('7', 'Pipeline complete');

	// Completion Report
	console.log(`\n✅ Pipeline Complete`);
	console.log(`\nFiles Created:`);
	filesCreated.forEach(f => console.log(`  ✅ ${f}`));
	console.log(`\nNext Steps:`);
	console.log(`  1. Review generated artifacts`);
	console.log(`  2. Run \`task-push ${args.specNumber}\` to sync tasks`);
	console.log(`  3. Begin implementation (Phase 2)`);
	console.log(`  4. Run tests per tests.md\n`);

	const result: CreateSpecsResult = {
		specNumber: args.specNumber,
		featureName: args.featureName,
		specDir,
		filesCreated,
		tasksCreated: args.tasks?.length || 0,
		testsGenerated: generateTests,
		lifecycleGenerated,
	};

	const audit: AuditRecord = {
		timestamp: start.toISOString(),
		command: 'createspecs',
		input: { specNumber: args.specNumber, featureName: args.featureName, phase: args.phase || 'design' },
		result: result as unknown as Record<string, unknown>,
		user: args.user,
	};

	return { result: result as unknown as Record<string, unknown>, audit };
}
