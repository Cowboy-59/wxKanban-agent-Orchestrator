// Triage db914315: createspecs must leave an `Implemented By` back-reference on the scope.
import { describe, it, expect } from 'vitest';
import { addImplementedBy, scopeNumberOf } from '@wxkanban/preflight';
import { linkScopeToSpec } from '../../core/orchestrator/command-handlers/createspecs';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const SCOPE = [
	'<!-- wxkanban:synced sha256=abc at=2026-01-01T00:00:00.000Z -->',
	'# SCOPE-170: Catalogue Staging',
	'',
	'**Scope Number**: 170',
	'**Status**: `draft`',
	'**Source**: this document',
	'',
	'## Overview',
	'',
	'Body mentions **Implemented By**: nothing.',
].join('\n');

describe('addImplementedBy', () => {
	it('adds the line after the header fields, once', () => {
		const once = addImplementedBy(SCOPE, '171', '171-catalogue-staging');
		expect(once).toContain('**Source**: this document\n**Implemented By**: SPEC-171 (`specs/171-catalogue-staging/`)\n\n## Overview');
		expect(addImplementedBy(once, '171', '171-catalogue-staging')).toBe(once);
	});

	it('appends a second spec to the same line without duplicating', () => {
		const one = addImplementedBy(SCOPE, '171', '171-a');
		const two = addImplementedBy(one, '172', '172-b');
		expect(two.match(/^\*\*Implemented By\*\*:/gm)).toHaveLength(1);
		expect(two).toContain('SPEC-171 (`specs/171-a/`), SPEC-172 (`specs/172-b/`)');
		expect(addImplementedBy(two, '172', '172-b')).toBe(two);
		expect(addImplementedBy(two, '17', '17-c')).toContain('SPEC-17 (');
	});

	it('names the SPEC, never the scope number', () => {
		expect(addImplementedBy(SCOPE, '171', '171-x')).not.toContain('SPEC-170');
	});

	it('creates the line under a header with no fields', () => {
		expect(addImplementedBy('# Scope 9: X\n\n## Overview\n\nx', '9', '9-x')).toBe(
			'# Scope 9: X\n\n**Implemented By**: SPEC-9 (`specs/9-x/`)\n\n## Overview\n\nx',
		);
	});
});

describe('scopeNumberOf', () => {
	it('reads the field, else the title', () => {
		expect(scopeNumberOf(SCOPE)).toBe('170');
		expect(scopeNumberOf('# SCOPE-114: T\n')).toBe('114');
		expect(scopeNumberOf('# Scope 137: T\n')).toBe('137');
		expect(scopeNumberOf('no heading')).toBeUndefined();
	});
});

describe('linkScopeToSpec', () => {
	const args = { specNumber: '171', featureName: 'Catalogue Staging', scopeContent: SCOPE };

	it('rewrites the scope file once and skips the same-named folder', async () => {
		const root = mkdtempSync(join(tmpdir(), 'linkscope-'));
		const dir = join(root, 'Project-Scope');
		mkdirSync(join(dir, '170-catalogue-staging'), { recursive: true });
		writeFileSync(join(dir, '170-catalogue-staging.md'), SCOPE);
		expect(await linkScopeToSpec(args, '171-catalogue-staging', root)).toBe(join(dir, '170-catalogue-staging.md'));
		const text = readFileSync(join(dir, '170-catalogue-staging.md'), 'utf8');
		expect(text.match(/Implemented By\*\*: SPEC-171/g)).toHaveLength(1);
		expect(await linkScopeToSpec(args, '171-catalogue-staging', root)).toBeUndefined();
		expect(readFileSync(join(dir, '170-catalogue-staging.md'), 'utf8')).toBe(text);
	});

	it('is a no-op without a scope file', async () => {
		const root = mkdtempSync(join(tmpdir(), 'linkscope-'));
		expect(await linkScopeToSpec(args, '171-x', root)).toBeUndefined();
	});
});
