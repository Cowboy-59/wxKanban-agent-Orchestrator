// Triage 2026-12-03 #7 (79e8c09f, cccbafc0): createSpecs wrote spec.md and plan.md from fixed
// template text and doubled task ids ("T001 — T001 —"). One set of pure helpers, shared by the
// hosted create_specs and the kit's createspecs handler, so both derive the documents from the
// scope itself.
import { stripScopeSyncMarker } from './scope-sync.js';

export interface ScopeSection {
  /** Heading text without the leading `## `. */
  heading: string;
  /** Everything up to the next `## ` heading, trimmed. Sub-headings stay inside. */
  body: string;
}

export interface SplitScope {
  /** The `# ` title line's text, when the scope starts with one. */
  title?: string;
  /** Header lines between the title and the first section (`**Depends On**: ...` and the like). */
  preamble: string;
  sections: ScopeSection[];
}

export interface PlanTask {
  title: string;
}

const FENCE = /^\s*(```|~~~)/;

/**
 * Split a scope document on its `## ` headings, ignoring headings inside code fences. A leading
 * scope-sync marker line is dropped: it belongs to the scope file, not to anything built from it.
 */
export function splitScopeSections(content: string): SplitScope {
  const lines = stripScopeSyncMarker(content).replace(/\r\n/g, '\n').split('\n');
  let title: string | undefined;
  const preamble: string[] = [];
  const sections: Array<{ heading: string; lines: string[] }> = [];
  let inFence = false;
  for (const line of lines) {
    if (FENCE.test(line)) inFence = !inFence;
    if (!inFence && title === undefined && sections.length === 0 && /^#\s+\S/.test(line) && preamble.join('').trim() === '') {
      title = line.replace(/^#\s+/, '').trim();
      continue;
    }
    const h2 = !inFence ? line.match(/^##\s+(.+?)\s*#*\s*$/) : null;
    if (h2) {
      sections.push({ heading: h2[1].trim(), lines: [] });
      continue;
    }
    if (sections.length === 0) preamble.push(line);
    else sections[sections.length - 1].lines.push(line);
  }
  return {
    title,
    preamble: preamble.join('\n').trim(),
    sections: sections.map((s) => ({ heading: s.heading, body: s.lines.join('\n').trim() })),
  };
}

/** The first section whose heading matches one of the names (case-insensitive, prefix match). */
export function findScopeSection(split: SplitScope, names: string[]): ScopeSection | undefined {
  const wanted = names.map((n) => n.toLowerCase());
  return split.sections.find((s) => wanted.some((w) => s.heading.toLowerCase().startsWith(w)));
}

const TASK_ID_PREFIX = /^\s*\**\s*(T\d{3,}[a-z]?)\s*\**\s*(?:[:.—–-]\s*|\s+)/;

/** `T001 — Title` / `T001: Title` / `**T001** Title` → `{ id: 'T001', title: 'Title' }`. */
export function splitTaskIdPrefix(title: string): { id?: string; title: string } {
  const m = title.match(TASK_ID_PREFIX);
  if (!m) return { title: title.trim() };
  return { id: m[1], title: title.slice(m[0].length).trim() };
}

/**
 * Task ids for a supplied list. When every title already carries an id, those ids are kept (the
 * author numbered them); otherwise ids are stripped and the list is numbered T001.. in order, so
 * an id is never written twice and two tasks never share one.
 */
export function numberTasks<T extends PlanTask>(tasks: T[]): Array<{ id: string; title: string; task: T }> {
  const parsed = tasks.map((task) => ({ task, ...splitTaskIdPrefix(task.title) }));
  const allNumbered = parsed.length > 0 && parsed.every((p) => p.id);
  const ids = parsed.map((p) => p.id);
  const unique = new Set(ids).size === ids.length;
  return parsed.map((p, index) => ({
    id: allNumbered && unique ? (p.id as string) : `T${String(index + 1).padStart(3, '0')}`,
    title: p.title,
    task: p.task,
  }));
}

/** FR ids and titles in any of the forms the scope uses: `### FR-001 — T`, `**FR-001 — T.** body`. */
export function listFunctionalRequirements(content: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  let inFence = false;
  for (const line of content.replace(/\r\n/g, '\n').split('\n')) {
    if (FENCE.test(line)) inFence = !inFence;
    if (inFence) continue;
    const m =
      line.match(/^#{2,6}\s*\**\s*(FR-\d+)\**\s*[:.—–-]?\s*(.*?)\s*\**\s*$/) ??
      line.match(/^\*\*(FR-\d+)\s*[:.—–-]?\s*(.*?)\.?\*\*/);
    if (!m || seen.has(m[1])) continue;
    seen.add(m[1]);
    const label = m[2].replace(/\*+/g, '').replace(/\.$/, '').trim();
    out.push(label ? `${m[1]} — ${label}` : m[1]);
  }
  return out;
}

/** True when a section holds the author's content rather than the generator's "not supplied" marker. */
function hasAuthoredContent(section: ScopeSection | undefined): section is ScopeSection {
  if (!section || section.body.trim() === '') return false;
  return !/not supplied|^_?none\.?_?$/i.test(section.body.trim().split('\n')[0]);
}

/** Bullet / numbered / sub-heading lines of a section, at most `max`, for a plan summary. */
function outline(body: string, max = 8): string[] {
  const lines = body
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => /^([-*]\s+|\d+\.\s+|#{3,6}\s+)/.test(l))
    .map((l) => `- ${l.replace(/^([-*]\s+|\d+\.\s+|#{3,6}\s+)/, '')}`);
  return lines.length > max ? [...lines.slice(0, max), `- … ${lines.length - max} more in the spec`] : lines;
}

const PHASES: Array<{ name: string; sections: string[] }> = [
  { name: 'Data model', sections: ['Data Requirements', 'Key Entities', 'Data Model'] },
  { name: 'API', sections: ['API Routes', 'API', 'Endpoints'] },
  { name: 'User interface', sections: ['Frontend Components', 'Frontend', 'UI'] },
  { name: 'Verification', sections: ['User Scenarios', 'Acceptance'] },
];

/**
 * plan.md derived from the scope: what it delivers, its requirements, phases from the technical
 * sections it actually has, the tasks, and the constraints and dependencies it records. Nothing
 * here is invented: a part the scope does not have is left out or said to be absent.
 */
export function buildPlanFromScope(input: {
  specNumber: string;
  featureName: string;
  scopeContent: string;
  tasks?: PlanTask[];
  date?: string;
}): string {
  const split = splitScopeSections(input.scopeContent);
  const dependsOn = split.preamble.match(/^\*\*Depends On\*\*:\s*(.+)$/m)?.[1]?.trim();
  const source = split.preamble.match(/^\*\*Source\*\*:\s*(.+)$/m)?.[1]?.trim();
  const overview = findScopeSection(split, ['Overview']);
  const summary = overview?.body.split(/\n\s*\n/)[0]?.trim();
  const requirements = listFunctionalRequirements(input.scopeContent);

  const lines: string[] = [`# Implementation Plan: ${input.featureName}`, ''];
  lines.push(`**Spec**: SPEC-${input.specNumber}`);
  if (source) lines.push(`**Scope**: ${source}`);
  // No date unless asked: the same scope must build the same plan, so a re-push is a no-op.
  if (input.date) lines.push(`**Date**: ${input.date}`);
  lines.push('');

  lines.push('## Summary', '', summary && !/^#/.test(summary) ? summary : `Delivers ${input.featureName} as the scope defines it.`, '');

  lines.push('## Requirements', '');
  if (requirements.length > 0) lines.push(...requirements.map((r) => `- ${r}`));
  else lines.push('_The scope names no FR-NNN requirements; see spec.md._');
  lines.push('');

  lines.push('## Phases', '');
  let phaseNumber = 0;
  for (const phase of PHASES) {
    const section = phase.sections.map((name) => findScopeSection(split, [name])).find(hasAuthoredContent);
    if (!section) continue;
    phaseNumber += 1;
    lines.push(`### Phase ${phaseNumber}: ${phase.name}`, '', `From the scope's **${section.heading}** section.`, '');
    const items = outline(section.body);
    if (items.length > 0) lines.push(...items, '');
  }
  if (phaseNumber === 0) {
    lines.push(
      '### Phase 1: Implementation',
      '',
      requirements.length > 0
        ? `Deliver ${requirements.map((r) => r.split(' — ')[0]).join(', ')}.`
        : 'The scope has no Data, API, UI or scenario sections to phase by; plan from spec.md.',
      '',
    );
  }

  if (input.tasks && input.tasks.length > 0) {
    lines.push('## Tasks', '');
    for (const t of numberTasks(input.tasks)) lines.push(`- ${t.id} — ${t.title}`);
    lines.push('', 'Detail in [tasks.md](tasks.md).', '');
  }

  lines.push('## Known Issues & Constraints', '');
  const constraints = findScopeSection(split, ['Constraints']);
  const questions = findScopeSection(split, ['Open Questions']);
  const known = [
    ...(hasAuthoredContent(constraints) ? outline(constraints.body, 20) : []),
    ...(hasAuthoredContent(questions) ? outline(questions.body, 20).map((l) => l.replace(/^- /, '- Open question: ')) : []),
  ];
  lines.push(...(known.length > 0 ? known : ['_None recorded in the scope._']), '');

  lines.push('## Dependencies', '', dependsOn ?? '_The scope has no **Depends On** line._', '');
  return lines.join('\n');
}

/** The scope's own number: its `**Scope Number**:` field, else the `# SCOPE-NNN` / `# Scope NNN` title. */
export function scopeNumberOf(content: string): string | undefined {
  const body = stripScopeSyncMarker(content);
  return (
    body.match(/^\*\*Scope Number\*\*:\s*(\d+)/m)?.[1] ??
    body.match(/^#\s+scope[-\s]+(\d+)/im)?.[1]
  );
}

/**
 * Add `SPEC-<specNumber>` to the scope's `**Implemented By**:` header line, creating the line
 * (after the last `**Key**:` header field) when the scope has none. Idempotent: a spec already
 * listed leaves the content byte-identical. SCOPE-NNN and SPEC-NNN are different numbers, so the
 * line always names the SPEC folder, never the scope's own number.
 */
export function addImplementedBy(content: string, specNumber: string, specDir: string): string {
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const lines = content.split(/\r?\n/);
  const entry = `SPEC-${specNumber} (\`specs/${specDir}/\`)`;
  const firstSection = lines.findIndex((l) => /^##\s/.test(l));
  const headerEnd = firstSection === -1 ? lines.length : firstSection;
  const existing = lines.slice(0, headerEnd).findIndex((l) => /^\*\*Implemented By\*\*:/.test(l));
  if (existing !== -1) {
    if (new RegExp(`\\bSPEC-${specNumber}(?!\\d)`).test(lines[existing])) return content;
    lines[existing] = `${lines[existing].replace(/\s+$/, '')}, ${entry}`;
    return lines.join(eol);
  }
  const h1 = lines.findIndex((l, i) => i < headerEnd && /^#\s+\S/.test(l));
  if (h1 === -1) return content;
  let at = h1;
  let i = h1 + 1;
  while (i < headerEnd && lines[i].trim() === '') i += 1;
  while (i < headerEnd && /^\*\*[^*]+\*\*:/.test(lines[i])) {
    at = i;
    i += 1;
  }
  if (at === h1) lines.splice(at + 1, 0, '', `**Implemented By**: ${entry}`);
  else lines.splice(at + 1, 0, `**Implemented By**: ${entry}`);
  return lines.join(eol);
}
