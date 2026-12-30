// Entry point for CLI command gateway (R4)
import * as fs from 'fs';
import * as path from 'path';
import { WorkflowEngine, DispatchOptions } from '../../../core/orchestrator/workflow-engine';
import { ProjectContext } from '../../../core/context/project-context';
import { LifecycleStage } from '../../../core/schemas/lifecycle';
// Spec 030 — getAllowedCommandsForStage replaces direct use of the legacy
// AllowedCommandsByStage + CrossCuttingCommands exports; SpecVerification
// re-exported from cli-adapter for import-path-swap convenience.
import {
	describeCommands,
	evaluateStageOnly,
	getCommandScoping,
	SpecVerification,
} from '../../../core/policy/adapters/cli-adapter';
// [SCOPE 123 / T018] scoped commands read the named scope's stage from the hub
import { fetchScopeFacts, formatHubUnreachable } from '../../../core/stage/remote';
import { buildSpecVerification, extractScopeNumber } from './spec-verification';
// Spec 031 Phase 2 — batch-mode `implement <scope>` dispatches directly to the
// orchestrator's batch handler, bypassing WorkflowEngine. Surgical mode
// (`implement <scope>/<task>`) continues through WorkflowEngine unchanged.
import {
	handleImplementBatchCommand,
	formatBatchSummaryTable,
} from '../../../core/orchestrator/command-handlers/implement';
// [SCOPE 043 / T017] materialize accepted-to-scope feedback seeds into draft files
import { materializeScopeSeeds } from '../../../core/orchestrator/command-handlers/materialize-seeds';
import { materializeStack } from '../../../core/orchestrator/command-handlers/materialize-stack';
// [SCOPE 162 / T012] Project Reference lookup, run from the project's _wxAI/ref library
import { handleRefCommand } from '../../../core/orchestrator/command-handlers/ref';
// [SCOPE 095 / T007] kit:configure runs before any project config exists — see
// runKitConfigureBootstrap below (Amendment A, FR-007).
import { agentRunsOption, configuredProjectId, handleKitConfigureCommand, KIT_TOKEN_HELP, otherTokenReadFirst } from '../../../core/orchestrator/command-handlers/kit-configure';
import { readTokenInput } from '../../../core/orchestrator/command-handlers/kit-token-input'; // [SCOPE 143 / T043]
// [SCOPE 143 / T042] stores the already configured token on this machine; needs no project config either
import { handleKitStoreTokenCommand } from '../../../core/orchestrator/command-handlers/kit-store-token';
// BUG-REPORT-kit-dbpush-tls-and-packaging.md — trust the OS cert store so the
// gateway works behind a corporate TLS-inspection proxy (Issue 1), and load
// .env so every gateway command (dbpush etc.) is authenticated (Issue 4).
import { trustSystemCertificates } from '../../../core/bootstrap/system-ca';
import { loadProjectEnv } from '../../../core/bootstrap/load-env';
// [SCOPE 150 / T006] one-time notice for the retired room keys in .env (FR-014)
import { noticeRetiredRoomKeys } from '../../../core/bootstrap/retired-room-keys';
// Dogfood the cockpit self-update from the kit's own startup path: the
// SessionStart hook runs `cli.ts --help`, which is the closest thing wxKanban
// has to a "terminal process that runs at startup". Without this the self-heal
// only fired on dbpush/implement/gateway-boot — none of which run in a setup
// that dogfoods the hosted MCP — so a hand-installed cockpit drifts stale.
import { ensureCockpitUpToDate } from '../../../core/orchestrator/cockpit-refresh';
// Same startup moment self-surfaces a newer *kit* release (notify + confirm —
// nothing is overwritten here). Best-effort, throttled, silent in the author
// repo. See core/orchestrator/kit-update-check.ts.
import { ensureKitUpToDate } from '../../../core/orchestrator/kit-update-check';
import { ensureEngineHooksForKitVersion, ensureRoutingHooksForKitVersion, ensureSessionFeedHookForKitVersion } from '../../../core/orchestrator/routing-hooks-sync'; // [SCOPE 143 / T026], [SCOPE 155 / T002], [SCOPE 093 / T012]

interface ProjectConfig {
	projectId: string;
	version: string;
	kitVersion: string;
}

function loadProjectConfig(): ProjectConfig {
	const configPath = path.resolve(process.cwd(), '.wxkanban-project.json');
	if (!fs.existsSync(configPath)) {
		throw new Error(`No .wxkanban-project.json found in ${process.cwd()}. Run kit init first.`);
	}
	const raw = fs.readFileSync(configPath, 'utf-8');
	return JSON.parse(raw) as ProjectConfig;
}

function resolveProjectContext(config: ProjectConfig): ProjectContext {
	// Read lifecycle stage from .wxai/project.json if it exists
	let lifecycleStage = LifecycleStage.Design;
	const wxaiPath = path.resolve(process.cwd(), '.wxai', 'project.json');
	if (fs.existsSync(wxaiPath)) {
		try {
			const wxai = JSON.parse(fs.readFileSync(wxaiPath, 'utf-8')) as Record<string, unknown>;
			const stage = wxai['lifecycleStage'] as string;
			if (stage && Object.values(LifecycleStage).includes(stage as LifecycleStage)) {
				lifecycleStage = stage as LifecycleStage;
			}
		} catch {
			// Use default
		}
	}

	// Read custom commands from ai-settings.json if present
	let customCommands: string[] | undefined;
	const aiSettingsPath = path.resolve(process.cwd(), 'ai-settings.json');
	if (fs.existsSync(aiSettingsPath)) {
		try {
			const settings = JSON.parse(fs.readFileSync(aiSettingsPath, 'utf-8')) as Record<string, unknown>;
			const cmds = settings['customCommands'] as string[] | undefined;
			if (Array.isArray(cmds)) {
				customCommands = cmds;
			}
		} catch {
			// Ignore
		}
	}

	return {
		projectId: config.projectId,
		projectName: path.basename(process.cwd()),
		description: '',
		lifecycleStage,
		features: [],
		artifacts: [],
		customCommands,
	};
}

// [SCOPE 123 / T009] BEGIN — printAvailableCommands: no project stage; each scoped command's stages
// A stage belongs to a scope (SCOPE-123), so the help prints no project stage:
// one would describe none of the project's scopes and gate nothing.
function printAvailableCommands(customCommands?: string[]): void {
	const commands = describeCommands(customCommands);
	// Help text is the CLI's output, not logging: written straight to stdout.
	const out = (line: string): void => {
		process.stdout.write(`${line}\n`);
	};
	out(`\nwxKanban Agent Orchestrator Kit`);
	out(`Stages belong to scopes: a scoped command runs when the scope it names is in one of its stages.\n`);
	out(`Scoped commands (name the scope, e.g. implement 123/T001):`);
	for (const c of commands.filter((x) => x.scoping === 'scoped')) {
		out(`  ${c.command.padEnd(18)} ${c.stages.join(', ')}`);
	}
	out(`\nCommands that run in any stage:`);
	for (const c of commands.filter((x) => x.scoping !== 'scoped')) {
		out(`  ${c.command}`);
	}
	out(`\n${KIT_TOKEN_HELP.join('\n')}`); // [SCOPE 143 / T042]
	console.log(`\nUsage: wxkanban-agent <command> [options]`);
	console.log(`\nFlag conventions:`);
	console.log(`  --key value      space-separated`);
	console.log(`  --key=value      = sign also accepted`);
	console.log(`  --kebab-case     converted to camelCase server-side (e.g. --feature-description → featureDescription)`);
	console.log(`  --camelCase      passed through unchanged`);
	console.log(`  --boolean-flag   passed as true when no value follows`);
	console.log(`\nExample:`);
	console.log(`  wxkanban-agent buildscope --feature-description "Time tracking" --quick`);
	console.log(`  wxkanban-agent buildscope --featureDescription="Time tracking" --quick`);

	const slashCount = countSlashCommands();
	if (slashCount > 0) {
		console.log(`\nClaude Code / slash commands (${slashCount} available):`);
		console.log(`  wxkanban-agent --list-slash    # list with descriptions`);
	}
}
// [SCOPE 123 / T009] END

/**
 * Walk _wxAI/commands/<name>.md in the project root and return their metadata.
 * Skips ENFORCEMENT_SUMMARY.md and any non-.md files. Description is parsed
 * from the YAML frontmatter `description:` line; falls back to the first
 * non-blank `# Title` line.
 */
function listSlashCommands(): Array<{ name: string; description: string }> {
	const cmdDir = path.resolve(process.cwd(), '_wxAI', 'commands');
	if (!fs.existsSync(cmdDir)) return [];
	const entries: Array<{ name: string; description: string }> = [];
	for (const file of fs.readdirSync(cmdDir).sort()) {
		if (!file.endsWith('.md')) continue;
		if (file === 'ENFORCEMENT_SUMMARY.md') continue;
		const full = path.join(cmdDir, file);
		let content = '';
		try {
			content = fs.readFileSync(full, 'utf-8');
		} catch {
			continue;
		}
		const name = file.replace(/\.md$/, '');
		let description = '';
		// Frontmatter description (between --- markers)
		const fm = content.match(/^---\s*\n([\s\S]*?)\n---/);
		if (fm) {
			const m = fm[1].match(/^description:\s*(.+)$/m);
			if (m) description = m[1].trim().replace(/^["']|["']$/g, '');
		}
		if (!description) {
			// Fall back to the first H1 heading
			const m = content.match(/^#\s+(.+?)(?:\s+—\s+|\s+-\s+|\s*$)/m);
			if (m) description = m[1].trim();
		}
		entries.push({ name, description });
	}
	return entries;
}

function countSlashCommands(): number {
	try {
		const cmdDir = path.resolve(process.cwd(), '_wxAI', 'commands');
		if (!fs.existsSync(cmdDir)) return 0;
		return fs.readdirSync(cmdDir).filter((f) => f.endsWith('.md') && f !== 'ENFORCEMENT_SUMMARY.md').length;
	} catch {
		return 0;
	}
}

function printSlashCommands(): void {
	const cmds = listSlashCommands();
	console.log(`\nClaude Code / slash commands shipped with this kit (${cmds.length}):`);
	if (cmds.length === 0) {
		console.log(`  (none found at ${path.resolve(process.cwd(), '_wxAI', 'commands')})`);
		return;
	}
	const widest = cmds.reduce((w, c) => Math.max(w, c.name.length), 0);
	for (const c of cmds) {
		const desc = c.description || '(no description in frontmatter)';
		console.log(`  /${c.name.padEnd(widest)}  ${desc}`);
	}
	console.log(`\nSource: _wxAI/commands/<name>.md`);
	console.log(`Skills shipped at .claude/<skill>/ (use the matching slash command or load directly in Claude Code).`);
}

// Spec 031 Phase 2 — file-based proposal source.
// Convention: per-task proposal at `.wxai/proposals/<scope>/<taskId>.json`.
// The driving system (today: editor AI writes files; future: claude coworker
// pipes directly) populates this directory before invoking `implement <scope>`.
// Tasks with no proposal file are recorded as skipped (no proposal provided).
function createFileBasedProposalSource(
	projectRoot: string,
	scope: string,
): (taskId: string) => Promise<string | undefined> {
	return async (taskId: string) => {
		const proposalPath = path.resolve(
			projectRoot,
			'.wxai',
			'proposals',
			scope,
			`${taskId}.json`,
		);
		if (!fs.existsSync(proposalPath)) {
			return undefined;
		}
		return fs.readFileSync(proposalPath, 'utf-8');
	};
}

// [SCOPE 095 / T007] BEGIN — kit:configure bootstrap short-circuit (Amendment A, FR-007).
// This cannot go through WorkflowEngine.dispatch: main() builds a ProjectContext
// via loadProjectConfig(), which throws "No .wxkanban-project.json found ... Run
// kit init first." on precisely the un-bootstrapped project kit:configure exists
// to bootstrap. Parses its own flags (both `--k v` and `--k=v`) and returns the
// handler's exit code. The HTTP gateway surface routes through dispatch() instead.
// MODIFIED-BY: [SCOPE 143 / T042] — the send switch, --no-rescue-tokens, and the note on another token
// MODIFIED-BY: [SCOPE 143 / T043] — the token from standard input or a hidden prompt
async function runKitConfigureBootstrap(args: string[], readerEnv: NodeJS.ProcessEnv): Promise<number> {
	const flags: Record<string, string> = {};
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (!arg.startsWith('--')) continue;
		const eq = arg.indexOf('=');
		if (eq > -1) {
			flags[arg.slice(2, eq)] = arg.slice(eq + 1);
			continue;
		}
		const next = args[i + 1];
		if (next !== undefined && !next.startsWith('--')) {
			flags[arg.slice(2)] = next;
			i++;
		} else {
			flags[arg.slice(2)] = 'true';
		}
	}
	const pick = (...keys: string[]): string | undefined => {
		for (const key of keys) {
			if (flags[key] !== undefined) return flags[key];
		}
		return undefined;
	};

	const agentRuns = agentRunsOption(flags); // [SCOPE 143 / T042]
	if (agentRuns.error) {
		process.stdout.write(`${agentRuns.error}\n`);
		return 2;
	}
	const projectRoot = pick('project-root', 'projectRoot');
	// [SCOPE 143 / T043] BEGIN — standard input, hidden prompt or --token; the send switch alone needs none (FR-030)
	const switchOnly = agentRuns.value !== undefined && flags['token'] === undefined && pick('token-stdin', 'tokenStdin') === undefined;
	const given = switchOnly ? { token: '' } : await readTokenInput(flags);
	if (given.error) {
		process.stdout.write(`${given.error}\n`);
		return 2;
	}
	const token = given.token;
	if (!token && !switchOnly) agentRuns.value = undefined; // a token was asked for and none came: change nothing
	// [SCOPE 143 / T043] END

	const result = handleKitConfigureCommand({
		token,
		// loadProjectEnv() has already run, so a .env-supplied project id is a
		// usable default when the flag is omitted.
		// [SCOPE 143 / T043] then the id the project's own kit files hold, so giving a new token needs no id
		projectId: pick('project-id', 'projectId') ?? (process.env['WXKANBAN_PROJECT_ID'] || await configuredProjectId(projectRoot ?? process.cwd())) ?? '',
		mcpUrl: pick('mcp-url', 'mcpUrl'),
		writeTo: pick('write-to', 'writeTo') === '.env' ? '.env' : '.wxai',
		projectRoot,
		// [SCOPE 143 / T027] --no-session-defaults opts out of the FR-020 installer
		noSessionDefaults: pick('no-session-defaults', 'noSessionDefaults') === 'true',
		noRescueTokens: pick('no-rescue-tokens', 'noRescueTokens') === 'true',
		agentRuns: agentRuns.value,
	});
	const otherToken = result.exitCode === 0 && token
		? await otherTokenReadFirst({ projectRoot: projectRoot ?? process.cwd(), token, env: readerEnv })
		: null;
	// Human-facing CLI output goes to STDOUT via process.stdout.write — this is
	// program output a customer reads, not a log record. The operational record
	// goes to STDERR so piping stdout stays clean. Pino is deliberately NOT used:
	// the kit ships no logger and no pino dependency (it is intentionally lean,
	// like the pg/drizzle exclusion), and adding one for two lines would put a new
	// runtime dep in front of every consumer. Every sibling call site in the kit
	// uses console.* for the same reason.
	process.stdout.write(`${result.message}\n${otherToken ? `${otherToken}\n` : ''}`);
	console.error(
		`[kit:configure] exit=${result.exitCode} writeTo=${pick('write-to', 'writeTo') === '.env' ? '.env' : '.wxai'} tokenSupplied=${token ? 'yes' : 'no'}`,
	);
	return result.exitCode;
}
// [SCOPE 095 / T007] END

async function main(): Promise<void> {
	trustSystemCertificates();
	// [SCOPE 143 / T042] The token reader names the place a token came from, so it must see the environment
	// value as the person set it, not one loadProjectEnv() copies in from a file.
	const envToken = process.env['WXKANBAN_API_TOKEN'];
	loadProjectEnv();
	const readerEnv: NodeJS.ProcessEnv = { ...process.env, WXKANBAN_API_TOKEN: envToken };
	noticeRetiredRoomKeys(process.cwd()); // [SCOPE 150 / T006]
	const args = process.argv.slice(2);

	// [SCOPE 143 / T042] help for the two token commands, before either one does anything
	if ((args[0] === 'kit:configure' || args[0] === 'kit:store-token') && (args[1] === '--help' || args[1] === '-h')) {
		process.stdout.write(`${KIT_TOKEN_HELP.join('\n')}\n`);
		return;
	}

	// [SCOPE 095 / T007] Bootstrap command — must be reachable before the project
	// config it writes exists. Keep this above loadProjectConfig().
	if (args[0] === 'kit:configure') {
		process.exitCode = await runKitConfigureBootstrap(args.slice(1), readerEnv);
		return;
	}
	// [SCOPE 143 / T042] BEGIN — kit:store-token: this folder's configured token to this machine's store (FR-031)
	if (args[0] === 'kit:store-token') {
		const stored = await handleKitStoreTokenCommand({ env: readerEnv });
		process.stdout.write(`${stored.message}\n`);
		process.exitCode = stored.exitCode;
		return;
	}
	// [SCOPE 143 / T042] END

	const config = loadProjectConfig();
	const context = resolveProjectContext(config);

	if (args.length === 0 || args[0] === '--help' || args[0] === '-h') {
		// Startup self-heal: install the cockpit from the VS Code Marketplace when
		// it is not present (a gallery-managed copy auto-updates itself). Best-effort,
		// throttled once per process — never blocks or fails the help output.
		ensureCockpitUpToDate();
		ensureKitUpToDate();
		ensureRoutingHooksForKitVersion(); // [SCOPE 143 / T026] first run after a kit upgrade
		ensureSessionFeedHookForKitVersion(); // [SCOPE 155 / T002] first run after a kit upgrade
		ensureEngineHooksForKitVersion(); // [SCOPE 093 / T012] last, so the engine's entries stay after the others
		printAvailableCommands(context.customCommands);
		return;
	}

	if (args[0] === '--list-slash' || args[0] === '--list-slash-commands') {
		printSlashCommands();
		return;
	}

	if (args[0] === '--version' || args[0] === '-v') {
		const pkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', '..', '..', 'package.json'), 'utf-8')) as Record<string, unknown>;
		console.log(`wxkanban-agent v${pkg['version'] || '1.0.0'}`);
		return;
	}

	const command = args[0];

	// [SCOPE 162 / T012] BEGIN — `ref`: cross-cutting, reads the local index; its own
	// arguments, text and exit codes (0 match, 3 ambiguous, 4 no match, 2 usage) pass through.
	if (command === 'ref') {
		const r = await handleRefCommand(args.slice(1), { projectRoot: process.cwd() });
		if (r.text) process.stdout.write(`${r.text}\n`);
		process.exitCode = r.exit;
		return;
	}
	// [SCOPE 162 / T012] END

	const rawOptions: Record<string, unknown> = {};

	// BUG-7: pre-split `--key=value` into `--key value` so the standard
	// shell convention works alongside the existing space-separated form.
	// Without this, `--feature-description="x"` was parsed as a single
	// boolean flag with key `feature-description="x"` and the MCP call
	// crashed with `featureDescription: Required`.
	const expandedArgs: string[] = [];
	for (let i = 1; i < args.length; i++) {
		const a = args[i];
		if (a.startsWith('--') && a.includes('=')) {
			const eq = a.indexOf('=');
			expandedArgs.push(a.slice(0, eq), a.slice(eq + 1));
		} else {
			expandedArgs.push(a);
		}
	}

	// Parse CLI flags: --key value or --flag; collect positionals into `_`
	const positionals: string[] = [];
	for (let i = 0; i < expandedArgs.length; i++) {
		const arg = expandedArgs[i];
		if (arg.startsWith('--')) {
			const key = arg.slice(2);
			const next = expandedArgs[i + 1];
			if (next !== undefined && !next.startsWith('--')) {
				rawOptions[key] = next;
				i++;
			} else {
				rawOptions[key] = true;
			}
		} else {
			positionals.push(arg);
		}
	}
	if (positionals.length > 0) {
		rawOptions['_'] = positionals;
	}

	const user = (rawOptions['user'] as string) || process.env['USER'] || 'cli-user';
	delete rawOptions['user'];

	// [SCOPE 123 / T018] BEGIN — resolve the named scope's stage before any gate runs.
	// A scoped command is judged on the stage of the scope it names, read from the
	// hub. Unreachable hub: refuse, never fall back to .wxai/project.json. Batch
	// `implement <scope>` is gated here too; it used to bypass the gate entirely.
	if (getCommandScoping(command) === 'scoped') {
		const named = extractScopeNumber(command, rawOptions);
		if (named) {
			const lookup = await fetchScopeFacts({
				projectId: config.projectId,
				specNumber: named,
				projectRoot: process.cwd(),
			});
			if (!lookup.ok) {
				console.error(JSON.stringify({ status: 'error', code: 'HUB_UNREACHABLE', error: formatHubUnreachable(command, named, lookup.reason) }, null, 2));
				process.exitCode = 1;
				return;
			}
			context.scope = lookup.facts;
		}
		if (command === 'implement' && /^[0-9]{3}$/.test(positionals[0] ?? '')) {
			const gate = evaluateStageOnly(context.scope, command, context.customCommands);
			if (!gate.allowed) {
				console.error(JSON.stringify({ status: 'error', code: gate.refusal?.code, error: gate.reason, refusal: gate.refusal }, null, 2));
				process.exitCode = 1;
				return;
			}
		}
	}
	// [SCOPE 123 / T018] END

	// Spec 031 Phase 2 — batch-mode short-circuit for `implement <scope>`.
	// A positional matching ^\d{3}$ is batch mode; ^\d{3}/T\d+$ is surgical
	// (passes through to WorkflowEngine unchanged); anything else with the
	// implement command is a malformed argument.
	if (command === 'implement' && positionals.length > 0) {
		const positional = positionals[0]!;
		if (/^[0-9]{3}$/.test(positional)) {
			const batchResult = await handleImplementBatchCommand({
				scope: positional,
				projectRoot: process.cwd(),
				projectId: config.projectId,
				dryRun: rawOptions['dry-run'] === true || rawOptions['dryRun'] === true,
				acceptDrift: rawOptions['accept-drift'] === true || rawOptions['acceptDrift'] === true,
				continueOnError:
					rawOptions['continue-on-error'] === true ||
					rawOptions['continueOnError'] === true,
				proposalSource: createFileBasedProposalSource(process.cwd(), positional),
			});
			const verbose = rawOptions['verbose'] === true;
			console.log(formatBatchSummaryTable(batchResult, { verbose }));
			process.exitCode = batchResult.exitCode; return; // Issue 2: drain, don't hard-exit after hub fetch
		} else if (!/^[0-9]{3}\/T[0-9]+$/.test(positional)) {
			console.error(
				`Fatal: invalid <scope> or <scope>/<task> argument: ${positional}`,
			);
			process.exit(2);
		}
		// else: surgical mode, falls through to WorkflowEngine.dispatch below.
	}

	// [SCOPE 043 / T017] BEGIN — materialize accepted-to-scope feedback seeds.
	// Pulls seeds for the sink project, writes draft specs/Project-Scope/NNN-*.md
	// with a collision-safe number, and reports each number back to the server.
	if (command === 'materialize-seeds') {
		const results = await materializeScopeSeeds({ projectRoot: process.cwd() });
		if (results.length === 0) {
			console.log('No pending scope seeds to materialize.');
		} else {
			for (const r of results) {
				const label =
					r.status === 'written'
						? `✓ ${r.scopeNumber}  ${r.file}`
						: r.status === 'skipped-exists'
							? `• skipped (exists): ${r.file}`
							: `✗ error: ${r.error}`;
				console.log(`${label}   [feedback ${r.feedbackId.slice(0, 8)}]`);
			}
		}
		return;
	}
	// [SCOPE 043 / T017] END

	// [SCOPE 055] BEGIN — materialize the project's stack.md from the ProjectStack doc.
	if (command === 'materialize-stack') {
		const r = await materializeStack({ projectRoot: process.cwd() });
		const label =
			r.status === 'written' ? `✓ wrote ${r.file}`
			: r.status === 'unchanged' ? `• ${r.file} already up to date`
			: r.status === 'conflict' ? `! ${r.file} differs from the saved Stack & Style — run /buildstack to reconcile (not overwritten)`
			: r.status === 'none' ? 'No Stack & Style set for this project yet.'
			: `✗ error: ${r.error}`;
		console.log(label);
		return;
	}
	// [SCOPE 055] END

	// BUG-11: spec-gated commands (`implement`, `createtesttasks`, etc.) need
	// SpecVerification in DispatchOptions or evaluateSpecFirst hard-blocks them.
	// Build it from the local filesystem — implement.ts reads the same artifacts
	// via loadSpecBundle, so disk presence is the right gate.
	// [SCOPE 042 / T037] default project-id for surgical `implement <scope>/<task>`
	// so the single-task cockpit sync (FR-006/SC-3) fires without the user having
	// to pass --project-id. Batch mode already uses config.projectId above.
	if (command === 'implement' && rawOptions['project-id'] === undefined && config.projectId) {
		rawOptions['project-id'] = config.projectId;
	}

	const scopeNum = extractScopeNumber(command, rawOptions);
	const specVerification: SpecVerification | undefined = scopeNum
		? buildSpecVerification(scopeNum, process.cwd())
		: undefined;
	const dispatchOptions: DispatchOptions | undefined = specVerification
		? { specVerification }
		: undefined;

	const { result, audit } = await WorkflowEngine.dispatch(context, command, rawOptions, user, dispatchOptions);

	if (result.success) {
		console.log(JSON.stringify({ status: 'success', artifact: result.artifact, audit }, null, 2));
	} else {
		console.error(JSON.stringify({ status: 'error', error: result.error, audit }, null, 2));
		process.exitCode = 1;
		return;
	}
}

main().catch((err: Error) => {
	console.error(`Fatal: ${err.message}`);
	process.exitCode = 1;
});
