// Workflow engine — with spec-first enforcement
// Spec 030 — swapped from command-policy to the new policy/adapters/cli-adapter.
// Behavioral shape preserved: evaluateStageOnly matches the legacy
// evaluateWithDetails (stage-only check); evaluateCommand matches the legacy
// evaluateSpecFirst (stage + spec-first); isSpecGatedCommand unchanged.
import {
	evaluateStageOnly,
	evaluateCommand,
	isSpecGatedCommand,
	SpecVerification,
	ForceOverride,
} from '../policy/adapters/cli-adapter';
import { LifecycleClient, LifecycleClientConfig } from '../../services/lifecycle-api/lifecycle-client';
import { BuildScopeWorker } from '../../workers/ai/buildscope-worker';
import { ProjectContext } from '../context/project-context';
import { LifecycleStage } from '../schemas/lifecycle';
import { CommandResult } from '../schemas/commands';
import { AuditRecord, ScopeDraft } from '../schemas/artifacts';
import { assertEntitled } from '../license/preflight';

export type BuildScopeInput = Partial<ScopeDraft>;

export interface DbPushOptions {
	dryRun?: boolean;
	spec?: string;
	force?: boolean;
	skipLifecycle?: boolean;
}

export interface DispatchOptions {
	specVerification?: SpecVerification;
	override?: ForceOverride;
}

export class WorkflowEngine {
	static async runBuildScope(
		context: ProjectContext,
		input: BuildScopeInput,
		user?: string
	): Promise<{ result: CommandResult<ScopeDraft>; audit: AuditRecord }> {
		const timestamp = new Date().toISOString();
		const policy = evaluateStageOnly(
			context.scope, 'buildscope', context.customCommands
		);
		if (!policy.allowed) {
			const result: CommandResult<ScopeDraft> = { success: false, error: policy.reason };
			const audit: AuditRecord = { timestamp, command: 'buildscope', input: input as Record<string, unknown>, result: result as unknown as Record<string, unknown>, user };
			return { result, audit };
		}
		const draft = await BuildScopeWorker.generateScopeDraft(input);
		const artifactResult = await LifecycleClient.createArtifactStatic(draft);
		if (!artifactResult.success) {
			const result: CommandResult<ScopeDraft> = { success: false, error: 'Artifact creation failed' };
			const audit: AuditRecord = { timestamp, command: 'buildscope', input: input as Record<string, unknown>, result: result as unknown as Record<string, unknown>, user };
			return { result, audit };
		}
		await LifecycleClient.transitionFeatureStatic(artifactResult.id!, LifecycleStage.Implementation);
		const result: CommandResult<ScopeDraft> = { success: true, artifact: draft };
		const audit: AuditRecord = { timestamp, command: 'buildscope', input: input as Record<string, unknown>, result: result as unknown as Record<string, unknown>, user };
		return { result, audit };
	}

	static async runDbPush(
		context: ProjectContext,
		options: DbPushOptions,
		user?: string
	): Promise<{ result: CommandResult<Record<string, unknown>>; audit: AuditRecord }> {
		const timestamp = new Date().toISOString();
		const policy = evaluateStageOnly(
			context.scope, 'dbpush', context.customCommands
		);
		if (!policy.allowed) {
			const result: CommandResult<Record<string, unknown>> = { success: false, error: policy.reason };
			const audit: AuditRecord = { timestamp, command: 'dbpush', input: options as unknown as Record<string, unknown>, result: result as unknown as Record<string, unknown>, user };
			return { result, audit };
		}
		const { handleDbPushCommand } = await import('./command-handlers/dbpush');
		// CLI passes flags as their literal kebab form (`--dry-run` → `dry-run`).
		// Map to the camelCase the handler expects.
		const raw = options as unknown as Record<string, unknown>;
		const mapped: DbPushOptions = {
			dryRun: raw['dry-run'] === true || raw['dryRun'] === true,
			force: raw['force'] === true,
			skipLifecycle: raw['skip-lifecycle'] === true || raw['skipLifecycle'] === true,
			spec: typeof raw['spec'] === 'string' ? (raw['spec'] as string) : undefined,
		};
		const pushResult = await handleDbPushCommand(mapped);
		const result: CommandResult<Record<string, unknown>> = { success: true, artifact: pushResult as unknown as Record<string, unknown> };
		const audit: AuditRecord = { timestamp, command: 'dbpush', input: options as unknown as Record<string, unknown>, result: result as unknown as Record<string, unknown>, user };
		return { result, audit };
	}

	static async runImplement(
		context: ProjectContext,
		options: Record<string, unknown>,
		user?: string,
	): Promise<{ result: CommandResult<Record<string, unknown>>; audit: AuditRecord }> {
		const timestamp = new Date().toISOString();
		const policy = evaluateStageOnly(
			context.scope, 'implement', context.customCommands,
		);
		if (!policy.allowed) {
			const result: CommandResult<Record<string, unknown>> = { success: false, error: policy.reason };
			const audit: AuditRecord = { timestamp, command: 'implement', input: options, result: result as unknown as Record<string, unknown>, user };
			return { result, audit };
		}

		const target = options['target'] as string | undefined;
		const positional = (options['_'] as string[] | undefined)?.[0] ?? target;
		const scopeTask = (positional || (options['scope-task'] as string | undefined) || '').toString();
		const match = scopeTask.match(/^(\d{3})\/(T\d+)$/);
		if (!match) {
			const result: CommandResult<Record<string, unknown>> = {
				success: false,
				error: `implement requires <scope>/<task> argument, e.g. 026/T009. Got: '${scopeTask}'`,
			};
			const audit: AuditRecord = { timestamp, command: 'implement', input: options, result: result as unknown as Record<string, unknown>, user };
			return { result, audit };
		}

		const { handleImplementCommand, ImplementError } = await import('./command-handlers/implement');
		try {
			const handlerResult = await handleImplementCommand({
				scope: match[1]!,
				task: match[2]!,
				dryRun: options['dry-run'] === true,
				replace: options['replace'] === true,
				modify: options['modify'] === true,
				acceptDrift: options['accept-drift'] === true,
				specsRoot: options['specs-root'] as string | undefined,
				fileOverride: options['file'] as string | undefined,
				projectId: options['project-id'] as string | undefined,
				// Spec 019 R6a — proposal from user's editor AI
				inputPath: options['input'] as string | undefined,
				proposalJson: options['proposal-json'] as string | undefined,
				printPromptOnly: options['print-prompt'] === true,
			});
			console.log(handlerResult.message);
			if (handlerResult.warnings.length > 0) {
				for (const w of handlerResult.warnings) console.warn(`  warn: ${w}`);
			}
			// Spec 019 R6a AC 3 — when called with --print-prompt, emit the
			// system + user prompt to stdout so the developer can paste it
			// into their editor AI.
			if (handlerResult.prompt) {
				console.log('\n=== SYSTEM PROMPT ===\n');
				console.log(handlerResult.prompt.systemPrompt);
				console.log('\n=== USER PROMPT ===\n');
				console.log(handlerResult.prompt.userPrompt);
				console.log('\n=== END PROMPT ===\n');
				console.log('Paste the above into your editor AI. When it returns a JSON');
				console.log('proposal, save it to a file and re-run:');
				console.log(`  wxkanban-agent implement ${match[1]}/${match[2]} --input <proposal.json>`);
			}
			const result: CommandResult<Record<string, unknown>> = {
				success: handlerResult.exitCode === 0,
				artifact: handlerResult as unknown as Record<string, unknown>,
			};
			if (handlerResult.exitCode !== 0) {
				result.error = handlerResult.message;
			}
			const audit: AuditRecord = { timestamp, command: 'implement', input: options, result: result as unknown as Record<string, unknown>, user };
			return { result, audit };
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			const exitCode = err instanceof ImplementError ? err.exitCode : 3;
			const result: CommandResult<Record<string, unknown>> = { success: false, error: `implement exited ${exitCode}: ${message}` };
			const audit: AuditRecord = { timestamp, command: 'implement', input: options, result: result as unknown as Record<string, unknown>, user };
			return { result, audit };
		}
	}

	// Spec 019 R6a — createspecs is MCP-input-driven. The user's editor AI
	// produces the CreateSpecsArgs JSON; this dispatcher passes it through
	// to the handler which writes the spec artifacts. No kit-internal AI.
	static async runCreateSpecs(
		context: ProjectContext,
		options: Record<string, unknown>,
		user?: string,
	): Promise<{ result: CommandResult<Record<string, unknown>>; audit: AuditRecord }> {
		const timestamp = new Date().toISOString();
		const policy = evaluateStageOnly(
			context.scope, 'createspecs', context.customCommands,
		);
		if (!policy.allowed) {
			const result: CommandResult<Record<string, unknown>> = { success: false, error: policy.reason };
			const audit: AuditRecord = { timestamp, command: 'createspecs', input: options, result: result as unknown as Record<string, unknown>, user };
			return { result, audit };
		}

		const { runCreateSpecsCommand, CreateSpecsError } = await import('./command-handlers/createspecs');
		try {
			const handlerResult = await runCreateSpecsCommand({
				inputPath: options['input'] as string | undefined,
				proposalJson: options['proposal-json'] as string | undefined,
				printPromptOnly: options['print-prompt'] === true,
			});
			console.log(handlerResult.message);
			if (handlerResult.prompt) {
				console.log('\n=== SYSTEM PROMPT ===\n');
				console.log(handlerResult.prompt.systemPrompt);
				console.log('\n=== USER PROMPT ===\n');
				console.log(handlerResult.prompt.userPrompt);
				console.log('\n=== END PROMPT ===\n');
				console.log('Paste the above into your editor AI. Save the returned JSON to a file,');
				console.log('then re-run:  wxkanban-agent createspecs --input <args.json>');
			}
			const result: CommandResult<Record<string, unknown>> = {
				success: handlerResult.exitCode === 0,
				artifact: handlerResult as unknown as Record<string, unknown>,
			};
			if (handlerResult.exitCode !== 0) {
				result.error = handlerResult.message;
			}
			const audit: AuditRecord = { timestamp, command: 'createspecs', input: options, result: result as unknown as Record<string, unknown>, user };
			return { result, audit };
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			const exitCode = err instanceof CreateSpecsError ? err.exitCode : 3;
			const result: CommandResult<Record<string, unknown>> = { success: false, error: `createspecs exited ${exitCode}: ${message}` };
			const audit: AuditRecord = { timestamp, command: 'createspecs', input: options, result: result as unknown as Record<string, unknown>, user };
			return { result, audit };
		}
	}

	static async runKitStatus(
		context: ProjectContext,
		options: Record<string, unknown>,
		user?: string,
	): Promise<{ result: CommandResult<Record<string, unknown>>; audit: AuditRecord }> {
		const timestamp = new Date().toISOString();
		const policy = evaluateStageOnly(
			context.scope, 'kit:status', context.customCommands,
		);
		if (!policy.allowed) {
			const result: CommandResult<Record<string, unknown>> = { success: false, error: policy.reason };
			const audit: AuditRecord = { timestamp, command: 'kit:status', input: options, result: result as unknown as Record<string, unknown>, user };
			return { result, audit };
		}
		const { handleKitStatusCommand } = await import('./command-handlers/kit-status');
		const handlerResult = await handleKitStatusCommand({
			format: (options['format'] as 'text' | 'json' | undefined) ?? 'text',
			strict: options['strict'] === true,
		});
		console.log(handlerResult.output);
		const success = handlerResult.exitCode === 0;
		const result: CommandResult<Record<string, unknown>> = success
			? { success: true, artifact: { summary: handlerResult.report?.summary, exitCode: handlerResult.exitCode } }
			: { success: false, error: `kit:status exited with code ${handlerResult.exitCode}` };
		const audit: AuditRecord = { timestamp, command: 'kit:status', input: options, result: result as unknown as Record<string, unknown>, user };
		return { result, audit };
	}

	// [SCOPE 095 / T007] BEGIN — kit:configure dispatch (Amendment A, FR-007).
	// The handler shipped with spec 028/T020 but was never routed, so every
	// invocation fell through to the policy adapter's unknown-command branch and
	// reported a stage violation. Synchronous handler; no MCP call.
	// MODIFIED-BY: [SCOPE 143 / T042] — the send switch
	static async runKitConfigure(
		context: ProjectContext,
		options: Record<string, unknown>,
		user?: string,
	): Promise<{ result: CommandResult<Record<string, unknown>>; audit: AuditRecord }> {
		const timestamp = new Date().toISOString();
		// The raw token must never reach the audit trail, which is persisted.
		const auditInput: Record<string, unknown> = { ...options };
		if (auditInput['token'] !== undefined) auditInput['token'] = '***redacted***';

		const policy = evaluateStageOnly(
			context.scope, 'kit:configure', context.customCommands,
		);
		if (!policy.allowed) {
			const result: CommandResult<Record<string, unknown>> = { success: false, error: policy.reason };
			const audit: AuditRecord = { timestamp, command: 'kit:configure', input: auditInput, result: result as unknown as Record<string, unknown>, user };
			return { result, audit };
		}

		const { agentRunsOption, handleKitConfigureCommand } = await import('./command-handlers/kit-configure');
		const agentRuns = agentRunsOption(options);
		if (agentRuns.error) {
			const result: CommandResult<Record<string, unknown>> = { success: false, error: agentRuns.error };
			const audit: AuditRecord = { timestamp, command: 'kit:configure', input: auditInput, result: result as unknown as Record<string, unknown>, user };
			return { result, audit };
		}
		const handlerResult = handleKitConfigureCommand({
			agentRuns: agentRuns.value,
			token: (options['token'] as string | undefined) ?? '',
			projectId:
				(options['project-id'] as string | undefined) ??
				(options['projectId'] as string | undefined) ??
				context.projectId,
			mcpUrl:
				(options['mcp-url'] as string | undefined) ??
				(options['mcpUrl'] as string | undefined),
			writeTo: options['write-to'] === '.env' || options['writeTo'] === '.env' ? '.env' : '.wxai',
			projectRoot:
				(options['project-root'] as string | undefined) ??
				(options['projectRoot'] as string | undefined),
		});
		// stdout = the message the operator reads; stderr = the operational record.
		// See the note in cli.ts runKitConfigureBootstrap: the kit carries no pino
		// dependency by design, so console.error is the record channel here.
		process.stdout.write(`${handlerResult.message}\n`);
		console.error(`[kit:configure] dispatch exit=${handlerResult.exitCode}`);
		const success = handlerResult.exitCode === 0;
		const result: CommandResult<Record<string, unknown>> = success
			? { success: true, artifact: { writtenTo: handlerResult.writtenTo, exitCode: handlerResult.exitCode } }
			: { success: false, error: handlerResult.message };
		const audit: AuditRecord = { timestamp, command: 'kit:configure', input: auditInput, result: result as unknown as Record<string, unknown>, user };
		return { result, audit };
	}
	// [SCOPE 095 / T007] END

	// [SCOPE 143 / T042] BEGIN — kit:store-token dispatch (FR-031); the CLI runs the handler directly
	static async runKitStoreToken(
		context: ProjectContext,
		options: Record<string, unknown>,
		user?: string,
	): Promise<{ result: CommandResult<Record<string, unknown>>; audit: AuditRecord }> {
		const timestamp = new Date().toISOString();
		const done = (result: CommandResult<Record<string, unknown>>): { result: CommandResult<Record<string, unknown>>; audit: AuditRecord } => ({
			result,
			audit: { timestamp, command: 'kit:store-token', input: options, result: result as unknown as Record<string, unknown>, user },
		});
		const policy = evaluateStageOnly(context.scope, 'kit:store-token', context.customCommands);
		if (!policy.allowed) return done({ success: false, error: policy.reason });

		const { handleKitStoreTokenCommand } = await import('./command-handlers/kit-store-token');
		const stored = await handleKitStoreTokenCommand({
			projectRoot:
				(options['project-root'] as string | undefined) ??
				(options['projectRoot'] as string | undefined),
		});
		process.stdout.write(`${stored.message}\n`);
		return done(
			stored.exitCode === 0
				? { success: true, artifact: { message: stored.message, exitCode: stored.exitCode } }
				: { success: false, error: stored.message },
		);
	}
	// [SCOPE 143 / T042] END

	static async runScaffoldFrontend(
		context: ProjectContext,
		options: Record<string, unknown>,
		user?: string,
	): Promise<{ result: CommandResult<Record<string, unknown>>; audit: AuditRecord }> {
		const timestamp = new Date().toISOString();
		const policy = evaluateStageOnly(
			context.scope, 'scaffold:frontend', context.customCommands,
		);
		if (!policy.allowed) {
			const result: CommandResult<Record<string, unknown>> = { success: false, error: policy.reason };
			const audit: AuditRecord = { timestamp, command: 'scaffold:frontend', input: options, result: result as unknown as Record<string, unknown>, user };
			return { result, audit };
		}
		const { handleScaffoldFrontend } = await import('./command-handlers/scaffold-frontend');
		const handlerResult = await handleScaffoldFrontend({
			dryRun: options['dry-run'] === true || options['dryRun'] === true,
			force: options['force'] === true,
			yes: options['yes'] === true,
		});
		console.log(handlerResult.output);
		const success = handlerResult.exitCode === 0;
		const result: CommandResult<Record<string, unknown>> = success
			? {
				success: true,
				artifact: {
					exitCode: handlerResult.exitCode,
					actions: handlerResult.actions,
					packageJsonChanged: handlerResult.packageJsonChanged,
					claudeMdChanged: handlerResult.claudeMdChanged,
				},
			}
			: { success: false, error: `scaffold:frontend exited with code ${handlerResult.exitCode}` };
		const audit: AuditRecord = { timestamp, command: 'scaffold:frontend', input: options, result: result as unknown as Record<string, unknown>, user };
		return { result, audit };
	}

	// wxConversion: scaffold the from-PDF conversion workspace (pre-convert/ +
	// rebuild/) + install the skill, then hand off to the editor AI. Runs no AI.
	static async runWxConversion(
		context: ProjectContext,
		options: Record<string, unknown>,
		user?: string,
	): Promise<{ result: CommandResult<Record<string, unknown>>; audit: AuditRecord }> {
		const timestamp = new Date().toISOString();
		const policy = evaluateStageOnly(
			context.scope, 'wxconversion', context.customCommands,
		);
		if (!policy.allowed) {
			const result: CommandResult<Record<string, unknown>> = { success: false, error: policy.reason };
			const audit: AuditRecord = { timestamp, command: 'wxconversion', input: options, result: result as unknown as Record<string, unknown>, user };
			return { result, audit };
		}
		const { handleWxConversionCommand } = await import('./command-handlers/wxconversion');
		const handlerResult = handleWxConversionCommand({
			force: options['force'] === true,
			review: options['review'] === true,
		});
		console.log(handlerResult.output);
		const success = handlerResult.exitCode === 0;
		const result: CommandResult<Record<string, unknown>> = success
			? { success: true, artifact: { exitCode: handlerResult.exitCode, actions: handlerResult.actions } }
			: { success: false, error: `wxconversion exited with code ${handlerResult.exitCode}` };
		const audit: AuditRecord = { timestamp, command: 'wxconversion', input: options, result: result as unknown as Record<string, unknown>, user };
		return { result, audit };
	}

	// wxConversionScope: install the scope-generator skill and verify the
	// conversion artifacts exist (pre-convert/), then hand off. Runs no AI.
	static async runWxConversionScope(
		context: ProjectContext,
		options: Record<string, unknown>,
		user?: string,
	): Promise<{ result: CommandResult<Record<string, unknown>>; audit: AuditRecord }> {
		const timestamp = new Date().toISOString();
		const policy = evaluateStageOnly(
			context.scope, 'wxconversionscope', context.customCommands,
		);
		if (!policy.allowed) {
			const result: CommandResult<Record<string, unknown>> = { success: false, error: policy.reason };
			const audit: AuditRecord = { timestamp, command: 'wxconversionscope', input: options, result: result as unknown as Record<string, unknown>, user };
			return { result, audit };
		}
		const { handleWxConversionScopeCommand } = await import('./command-handlers/wxconversionscope');
		const handlerResult = handleWxConversionScopeCommand({
			force: options['force'] === true,
		});
		console.log(handlerResult.output);
		const success = handlerResult.exitCode === 0;
		const result: CommandResult<Record<string, unknown>> = success
			? { success: true, artifact: { exitCode: handlerResult.exitCode, actions: handlerResult.actions } }
			: { success: false, error: `wxconversionscope exited with code ${handlerResult.exitCode}` };
		const audit: AuditRecord = { timestamp, command: 'wxconversionscope', input: options, result: result as unknown as Record<string, unknown>, user };
		return { result, audit };
	}

	// cwConversion: Clarion counterpart to runWxConversion — scaffold the rebuild
	// workspace + install the skill from TXA/TXD/.clw source. Runs no AI.
	static async runCwConversion(
		context: ProjectContext,
		options: Record<string, unknown>,
		user?: string,
	): Promise<{ result: CommandResult<Record<string, unknown>>; audit: AuditRecord }> {
		const timestamp = new Date().toISOString();
		const policy = evaluateStageOnly(
			context.scope, 'cwconversion', context.customCommands,
		);
		if (!policy.allowed) {
			const result: CommandResult<Record<string, unknown>> = { success: false, error: policy.reason };
			const audit: AuditRecord = { timestamp, command: 'cwconversion', input: options, result: result as unknown as Record<string, unknown>, user };
			return { result, audit };
		}
		const { handleCwConversionCommand } = await import('./command-handlers/cwconversion');
		const handlerResult = handleCwConversionCommand({
			force: options['force'] === true,
			review: options['review'] === true,
		});
		console.log(handlerResult.output);
		const success = handlerResult.exitCode === 0;
		const result: CommandResult<Record<string, unknown>> = success
			? { success: true, artifact: { exitCode: handlerResult.exitCode, actions: handlerResult.actions } }
			: { success: false, error: `cwconversion exited with code ${handlerResult.exitCode}` };
		const audit: AuditRecord = { timestamp, command: 'cwconversion', input: options, result: result as unknown as Record<string, unknown>, user };
		return { result, audit };
	}

	// cwConversionScope: Clarion counterpart to runWxConversionScope — install the
	// scope-generator skill and verify the conversion artifacts exist. Runs no AI.
	static async runCwConversionScope(
		context: ProjectContext,
		options: Record<string, unknown>,
		user?: string,
	): Promise<{ result: CommandResult<Record<string, unknown>>; audit: AuditRecord }> {
		const timestamp = new Date().toISOString();
		const policy = evaluateStageOnly(
			context.scope, 'cwconversionscope', context.customCommands,
		);
		if (!policy.allowed) {
			const result: CommandResult<Record<string, unknown>> = { success: false, error: policy.reason };
			const audit: AuditRecord = { timestamp, command: 'cwconversionscope', input: options, result: result as unknown as Record<string, unknown>, user };
			return { result, audit };
		}
		const { handleCwConversionScopeCommand } = await import('./command-handlers/cwconversionscope');
		const handlerResult = handleCwConversionScopeCommand({
			force: options['force'] === true,
		});
		console.log(handlerResult.output);
		const success = handlerResult.exitCode === 0;
		const result: CommandResult<Record<string, unknown>> = success
			? { success: true, artifact: { exitCode: handlerResult.exitCode, actions: handlerResult.actions } }
			: { success: false, error: `cwconversionscope exited with code ${handlerResult.exitCode}` };
		const audit: AuditRecord = { timestamp, command: 'cwconversionscope', input: options, result: result as unknown as Record<string, unknown>, user };
		return { result, audit };
	}

	// vbConversion: VB6 counterpart to runCwConversion — scaffold the rebuild
	// workspace + install the skill from .vbp/.frm/.bas/.cls source. Runs no AI.
	static async runVbConversion(
		context: ProjectContext,
		options: Record<string, unknown>,
		user?: string,
	): Promise<{ result: CommandResult<Record<string, unknown>>; audit: AuditRecord }> {
		const timestamp = new Date().toISOString();
		const policy = evaluateStageOnly(
			context.scope, 'vbconversion', context.customCommands,
		);
		if (!policy.allowed) {
			const result: CommandResult<Record<string, unknown>> = { success: false, error: policy.reason };
			const audit: AuditRecord = { timestamp, command: 'vbconversion', input: options, result: result as unknown as Record<string, unknown>, user };
			return { result, audit };
		}
		const { handleVbConversionCommand } = await import('./command-handlers/vbconversion');
		const handlerResult = handleVbConversionCommand({
			force: options['force'] === true,
			review: options['review'] === true,
		});
		console.log(handlerResult.output);
		const success = handlerResult.exitCode === 0;
		const result: CommandResult<Record<string, unknown>> = success
			? { success: true, artifact: { exitCode: handlerResult.exitCode, actions: handlerResult.actions } }
			: { success: false, error: `vbconversion exited with code ${handlerResult.exitCode}` };
		const audit: AuditRecord = { timestamp, command: 'vbconversion', input: options, result: result as unknown as Record<string, unknown>, user };
		return { result, audit };
	}

	// vbConversionScope: VB6 counterpart to runCwConversionScope — install the
	// scope-generator skill and verify the conversion artifacts exist. Runs no AI.
	static async runVbConversionScope(
		context: ProjectContext,
		options: Record<string, unknown>,
		user?: string,
	): Promise<{ result: CommandResult<Record<string, unknown>>; audit: AuditRecord }> {
		const timestamp = new Date().toISOString();
		const policy = evaluateStageOnly(
			context.scope, 'vbconversionscope', context.customCommands,
		);
		if (!policy.allowed) {
			const result: CommandResult<Record<string, unknown>> = { success: false, error: policy.reason };
			const audit: AuditRecord = { timestamp, command: 'vbconversionscope', input: options, result: result as unknown as Record<string, unknown>, user };
			return { result, audit };
		}
		const { handleVbConversionScopeCommand } = await import('./command-handlers/vbconversionscope');
		const handlerResult = handleVbConversionScopeCommand({
			force: options['force'] === true,
		});
		console.log(handlerResult.output);
		const success = handlerResult.exitCode === 0;
		const result: CommandResult<Record<string, unknown>> = success
			? { success: true, artifact: { exitCode: handlerResult.exitCode, actions: handlerResult.actions } }
			: { success: false, error: `vbconversionscope exited with code ${handlerResult.exitCode}` };
		const audit: AuditRecord = { timestamp, command: 'vbconversionscope', input: options, result: result as unknown as Record<string, unknown>, user };
		return { result, audit };
	}

	static async runAuditFences(
		context: ProjectContext,
		options: Record<string, unknown>,
		user?: string,
	): Promise<{ result: CommandResult<Record<string, unknown>>; audit: AuditRecord }> {
		const timestamp = new Date().toISOString();
		const policy = evaluateStageOnly(
			context.scope, 'auditfences', context.customCommands,
		);
		if (!policy.allowed) {
			const result: CommandResult<Record<string, unknown>> = { success: false, error: policy.reason };
			const audit: AuditRecord = { timestamp, command: 'auditfences', input: options, result: result as unknown as Record<string, unknown>, user };
			return { result, audit };
		}
		const { handleAuditFencesCommand } = await import('./command-handlers/auditfences');
		const handlerResult = await handleAuditFencesCommand({
			path: options['path'] as string | undefined,
			format: (options['format'] as 'text' | 'json' | undefined) ?? 'text',
			strict: options['strict'] === true,
			baseline: options['baseline'] === true,
			history: options['history'] as string | undefined,
			specsRoot: options['specs-root'] as string | undefined,
			legacyFile: options['legacy-file'] as string | undefined,
			// Feedback eb1ffa02 (triage 2026-12-03 #26): `--files a.ts,b.ts` audits only those files.
			// Feedback 58db7862 / a731d128 (triage 2026-12-12 N3): positional paths mean the same as
			// `--files`; before this they were dropped and the whole tree was scanned.
			files: (() => {
				const named = typeof options['files'] === 'string'
					? options['files'].split(',').map((file) => file.trim()).filter((file) => file !== '')
					: [];
				const positional = Array.isArray(options['_'])
					? (options['_'] as unknown[]).filter((v): v is string => typeof v === 'string' && v.trim() !== '')
					: [];
				const all = [...named, ...positional];
				return all.length > 0 ? all : undefined;
			})(),
		});
		console.log(handlerResult.output);
		const success = handlerResult.exitCode === 0;
		const result: CommandResult<Record<string, unknown>> = success
			? { success: true, artifact: { summary: handlerResult.result?.summary, exitCode: handlerResult.exitCode } }
			: { success: false, error: `auditfences exited with code ${handlerResult.exitCode}` };
		const audit: AuditRecord = { timestamp, command: 'auditfences', input: options, result: result as unknown as Record<string, unknown>, user };
		return { result, audit };
	}

	// [SCOPE 103 / T007] BEGIN — reconcile a scope/spec group's on-disk files to
	// its archived status (move to/from specs/_archive/). Local FS only; allowed
	// in every lifecycle phase.
	static async runArchiveFiles(
		context: ProjectContext,
		options: Record<string, unknown>,
		user?: string,
	): Promise<{ result: CommandResult<Record<string, unknown>>; audit: AuditRecord }> {
		const timestamp = new Date().toISOString();
		const policy = evaluateStageOnly(
			context.scope, 'archive:files', context.customCommands,
		);
		if (!policy.allowed) {
			const result: CommandResult<Record<string, unknown>> = { success: false, error: policy.reason };
			const audit: AuditRecord = { timestamp, command: 'archive:files', input: options, result: result as unknown as Record<string, unknown>, user };
			return { result, audit };
		}
		const { handleArchiveFilesCommand } = await import('./command-handlers/archive-files');
		const specNumber = (options['spec-number'] ?? options['specNumber']) as string | undefined;
		const action = (options['action'] as 'archive' | 'unarchive' | undefined) ?? 'archive';
		const handlerResult = await handleArchiveFilesCommand({
			specNumber: specNumber ?? '',
			action,
			projectRoot: options['project-root'] as string | undefined,
		});
		console.log(handlerResult.output);
		const success = handlerResult.exitCode === 0;
		const result: CommandResult<Record<string, unknown>> = success
			? { success: true, artifact: handlerResult.result as unknown as Record<string, unknown> }
			: { success: false, error: `archive:files exited with code ${handlerResult.exitCode}` };
		const audit: AuditRecord = { timestamp, command: 'archive:files', input: options, result: result as unknown as Record<string, unknown>, user };
		return { result, audit };
	}
	// [SCOPE 103 / T007] END

	static async dispatch(
		context: ProjectContext,
		command: string,
		input: Record<string, unknown>,
		user?: string,
		options?: DispatchOptions,
	): Promise<{ result: CommandResult<unknown>; audit: AuditRecord }> {
		const timestamp = new Date().toISOString();

		// Phase 1B — entitlement preflight. Fails local-only commands closed when
		// the wxKanban subscription has lapsed (server-side Phase 1A covers the
		// MCP-backed commands). Exempts kit:status/help/kit:configure so a lapsed
		// customer can still diagnose and recover. Fails open on indeterminate cases.
		const license = await assertEntitled({ command });
		if (!license.allowed) {
			const result: CommandResult<unknown> = { success: false, error: license.reason };
			const audit: AuditRecord = {
				timestamp, command, input,
				result: {
					...result as unknown as Record<string, unknown>,
					entitlementBlocked: true,
					entitlementSource: license.source,
				},
				user,
			};
			return { result, audit };
		}

		// Spec-first enforcement: use evaluateSpecFirst for spec-gated commands
		const policy = isSpecGatedCommand(command)
			? evaluateCommand(
				context.scope,
				command,
				options?.specVerification,
				options?.override,
				context.customCommands,
			)
			: evaluateStageOnly(
				context.scope, command, context.customCommands
			);

		if (!policy.allowed) {
			const result: CommandResult<unknown> = { success: false, error: policy.reason };
			const audit: AuditRecord = {
				timestamp, command, input,
				result: {
					...result as unknown as Record<string, unknown>,
					policyBlocked: true,
					requiresSpecCheck: policy.requiresSpecCheck,
				},
				user,
			};
			return { result, audit };
		}

		// Log escalation attempts (override was requested but command is still blocked)
		if (policy.overrideUsed) {
			const escalationAudit: AuditRecord = {
				timestamp,
				command: 'policy-escalation',
				input: { command, reason: options?.override?.reason, blocked: true },
				result: { escalationLogged: true, commandBlocked: true, severity: 'critical' },
				user,
			};
			console.warn(`[AUDIT][ESCALATION] Force override DENIED for '${command}' — reason: ${options?.override?.reason}. Command remains blocked.`);
			void escalationAudit; // consumed by audit trail — command is NOT allowed through
		}

		switch (command) {
			case 'buildscope':
				return WorkflowEngine.runBuildScope(context, input as BuildScopeInput, user);
			case 'dbpush':
				return WorkflowEngine.runDbPush(context, input as DbPushOptions, user);
			case 'auditfences':
				return WorkflowEngine.runAuditFences(context, input, user);
			case 'implement':
				return WorkflowEngine.runImplement(context, input, user);
			case 'createspecs':
				return WorkflowEngine.runCreateSpecs(context, input, user);
			case 'kit:status':
				return WorkflowEngine.runKitStatus(context, input, user);
			// [SCOPE 095 / T007] Amendment A — bootstrap command, previously unrouted.
			case 'kit:configure':
				return WorkflowEngine.runKitConfigure(context, input, user);
			case 'kit:store-token': // [SCOPE 143 / T042]
				return WorkflowEngine.runKitStoreToken(context, input, user);
			case 'scaffold:frontend':
				return WorkflowEngine.runScaffoldFrontend(context, input, user);
			case 'archive:files':
				return WorkflowEngine.runArchiveFiles(context, input, user);
			case 'wxconversion':
				return WorkflowEngine.runWxConversion(context, input, user);
			case 'wxconversionscope':
				return WorkflowEngine.runWxConversionScope(context, input, user);
			case 'cwconversion':
				return WorkflowEngine.runCwConversion(context, input, user);
			case 'cwconversionscope':
				return WorkflowEngine.runCwConversionScope(context, input, user);
			case 'vbconversion':
				return WorkflowEngine.runVbConversion(context, input, user);
			case 'vbconversionscope':
				return WorkflowEngine.runVbConversionScope(context, input, user);
			default: {
				const result: CommandResult<unknown> = {
					success: false,
					error: `No handler registered for command '${command}'`,
				};
				const audit: AuditRecord = { timestamp, command, input, result: result as unknown as Record<string, unknown>, user };
				return { result, audit };
			}
		}
	}
}
