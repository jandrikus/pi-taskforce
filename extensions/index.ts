/**
 * pi-taskforce: TODO lists as plain Markdown files, subagents, and asking.
 *
 * This file is only wiring (§18). The layers underneath:
 *   todos/     the directory rule, the parser and the watcher
 *   agents/    definitions, the child processes, and what a parent does with them
 *   ask/       the question, where it goes, and the two surfaces that show it
 *   tools/     what the model can call
 *   naming/    what each model calls it
 *   prompts/   what the model reads
 *   ui/        what the user sees
 */

import { fileURLToPath } from "node:url";

import { getCurrentSystemMessage } from "@earendil-works/pi-ai";
import { type BeforeAgentStartEvent, type ExtensionAPI, type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";

import { AskBroker } from "./ask/broker.js";
import { Orchestration, REPORT_MESSAGE } from "./agents/orchestration.js";
import { type ModelChoice, modelProblems, type ModelLookup } from "./agents/models.js";
import { projectConfigFiles } from "./config/trust.js";
import { CostFeature } from "./costs/feature.js";
import { FrontendFeature } from "./frontend/feature.js";
import { FrontendHost } from "./frontend/host.js";
import { StatsFeature } from "./stats/feature.js";
import { ObserveFeature } from "./observe/feature.js";
import { CHILD_ENTRY } from "./agents/records.js";
import { settleWorktree, sweepWorktrees } from "./agents/worktree.js";
import { chooseIdentity, IDENTITY_WARNING_PREFIX, NATIVE_OPENING, replaceOpening, replaceOpeningText } from "./agents/identity.js";
import { addFileOps } from "./naming/files.js";
import { canonicalName, canonicalNames, type CanonicalTool, withEveryName } from "./naming/names.js";
import { Naming } from "./naming/naming.js";
import * as prompts from "./prompts/index.js";
import { type InheritedPrompt, Taskforce } from "./runtime.js";
import { type SessionRef, todoDir } from "./todos/dir.js";
import { copyOpenLists, TodoWatcher } from "./todos/watcher.js";
import { ANSWER_ENTRY } from "./ask/journal.js";
import { projectAskAnswers } from "./ask/recovery.js";
import type { ContextMessage } from "./ask/recovery.js";
import { Notices, SHELL_MESSAGE } from "./shells/notices.js";
import { outcome, Shells } from "./shells/shells.js";
import { registerAskTools } from "./tools/ask.js";
import { registerConsult } from "./tools/consult.js";
import { registerShellTools } from "./tools/shells.js";
import { registerSpawnTools } from "./tools/spawn.js";
import { registerSubagentTools } from "./tools/subagents.js";
import { listingText, TodoWidget } from "./ui/todos.js";

const EXTENSION_ENTRY = fileURLToPath(import.meta.url);
const QUESTION_MESSAGE = "pi-taskforce-question";
/** §17. Notes which background shells a session started and which of them ended. */
const SHELL_ENTRY = "pi-taskforce-shell";
/** A waiting subagent says so, or its parent would take the silence for a hang. */
const HEARTBEAT_MS = 5000;

export default function (pi: ExtensionAPI) {
	const tf = new Taskforce(process.cwd(), (record) => pi.appendEntry(CHILD_ENTRY, record));
	const features = tf.features;

	let ctxRef: ExtensionContext | null = null;
	// §6. What a child that pins no model inherits, kept apart from ctxRef, which
	// is dropped whenever a surface cannot be drawn.
	let currentModel: ModelChoice | null = null;
	let modelRegistry: ModelLookup | null = null;

	// §4, §5. Only a root keeps TODO lists, so only a root watches them. Its
	// directory belongs to its session, which is known once the session starts.
	const todos = tf.isRoot && features.todos ? new TodoWatcher(() => onChange()) : null;
	const sessionTodoDir = (session: SessionRef): string =>
		todoDir(tf.cwd, getAgentDir(), tf.settings.todos.dir, session);
	const todoWidget = todos ? new TodoWidget(todos, tf.settings.todos.widget) : null;

	// §14. A root session's cost view includes every recorded descendant. It is
	// kept here, not in the footer, so pi-footer and the built-in footer can keep
	// doing their own root-only accounting.
	const costs = tf.isRoot
		? new CostFeature({ getLive: () => (tf.supervisor?.liveRuns.length ?? 0) > 0 })
		: null;
	// §14. The read-only snapshot and `/stats`; the cost totals it reports are the
	// same cached ones as `/cost`, not a second accounting.
	const stats = costs ? new StatsFeature({ tf, costs, todos }) : null;
	// §9. A read-only view of this process's subagents for Pilot. It reads the
	// same runs and records; it cannot start, stop, steer or answer anything.
	const observe = new ObserveFeature({ tf });
	// §16. An optional frontend opts in on the bus; the producer never assumes it.
	const frontendHost = new FrontendHost(pi);
	const frontend = new FrontendFeature({ tf, host: frontendHost });

	// Every surface update goes through here. A context that has been replaced or
	// torn down is not drawn on: pi throws on a stale one, and a widget that cannot
	// be redrawn is not a reason to fail a turn.
	const onChange = (): void => {
		try {
			todoWidget?.refresh(ctxRef);
			refreshRunWidget(tf, ctxRef);
			refreshShellStatus(tf, ctxRef);
			refreshWaitingStatus(tf, ctxRef);
			refreshQuestionStatus(
				ctxRef,
				broker.waitingCount + broker.recoveredCount,
				broker.hiddenCount,
			);
			stats?.touch();
		} catch {
			ctxRef = null;
		}
	};

	/** Children's questions handed to pi that the model has not read yet. */
	let questionsQueued = 0;
	const broker = new AskBroker(pi, tf, {
		// §13. A child's question arrives like a report: after the current run,
		// starting a turn when the parent is idle.
		wake: (message) => {
			questionsQueued++;
			pi.sendMessage(
				{ customType: QUESTION_MESSAGE, content: message, display: true },
				{ deliverAs: "followUp", triggerTurn: true },
			);
		},
		onChange: () => onChange(),
	}, frontendHost);

	const orchestration = new Orchestration(pi, tf, onChange);

	// ---------------------------------------------------------- registration

	// §7, §15. What this agent reads about spawning. A forked child reproduces its
	// parent's decisions rather than deriving its own, because its prompt is its
	// parent's, verbatim (§8).
	const inherited = tf.inheritedPrompt;
	const spawnable = tf.identity?.spawnable ?? null;
	const canSpawnSomething = features.subagents && tf.depth < tf.maxDepth && spawnable?.length !== 0;

	const promptPlan: InheritedPrompt = inherited ?? {
		appended: "",
		subagentText: canSpawnSomething,
		registerRoster: canSpawnSomething,
		snippetTypes: spawnable ?? [...tf.catalog.byName.keys()],
	};
	// The appended prompt is fixed for the life of the session, so the provider's
	// prompt cache holds (§5, §15). pi loads this extension afresh for every
	// session, and a root's TODO directory is known at session start, so its prompt
	// is built there.
	if (inherited) promptPlan.appended = inherited.appended;
	else if (!todos) promptPlan.appended = buildAppendedPrompt(tf, promptPlan, null);

	// §15. Every tool below is registered through this, so it also has the names of
	// each model family; the session's model decides which one is active.
	// pi-claude-code otherwise puts `mcp__pi__` before every name. An explicit value wins; children inherit it.
	if (tf.settings.tools.naming === "native") process.env.PI_CLAUDE_CODE_NATIVE_TOOL_NAMES ??= "1";
	const forkAllowlist = tf.identity?.forked ? tf.toolLimits.enforced : null;
	const allowed = forkAllowlist && new Set(forkAllowlist.map(canonicalName));
	const naming = new Naming(pi, { enabled: tf.settings.tools.naming === "native", cwd: tf.cwd, allowed });
	tf.toolName = (tool, only) => naming.name(tool, only);
	// A model changed during a run finishes it under the names its prompt uses.
	let renameTo: { id: string } | null = null;

	// §3. A switched-off feature registers no tools and adds no prompt text.
	if (features.subagents) {
		registerSubagentTools(naming.registrar, tf, orchestration, { withPromptText: promptPlan.subagentText });
		registerSpawnTools(naming.registrar, tf, orchestration, {
			allowed: (name) => promptPlan.snippetTypes.includes(name),
			registerRoster: promptPlan.registerRoster,
		});
	}
	registerConsult(naming.registrar);
	// §17. The process that waits for its shells: a subagent, or a run without a user.
	const notices = new Notices(pi);
	const unattended = (ctx: ExtensionContext): boolean => !tf.isRoot || ctx.mode === "print" || ctx.mode === "json";
	// pi's own `bash` is switched off, so ours is not there either.
	if (features.shells && !tf.toolLimits.noBuiltinTools) {
		tf.shells = new Shells({
			notify: (shell, text) => {
				try {
					notices.add(text, { shell: shell.id, title: shell.title, kind: shell.kind, status: shell.status, ...(shell.exitCode === null ? {} : { exit: shell.exitCode }) });
				} catch {
					// The session has been replaced, and nobody is left to tell.
				}
			},
			changed: (shell) => {
				try {
					pi.appendEntry(SHELL_ENTRY, { id: shell.id, title: shell.title, running: shell.status === "running" });
				} catch {
					// The session has been replaced; its successor reports the shell as gone.
				}
				onChange();
			},
		});
		registerShellTools(naming.registrar, {
			cwd: tf.cwd, shells: tf.shells, unattended, toolName: tf.toolName,
			pi: () => {
				const settings = pi.getSettings();
				return { shellPath: settings.shellPath, commandPrefix: settings.shellCommandPrefix };
			},
		});
	}
	let heartbeat: ReturnType<typeof setInterval> | null = null;
	registerAskTools(naming.registrar, broker, { ask: features.ask });
	costs?.register(pi);
	stats?.register(pi);
	// Before any session starts, so a request cannot race the listener's setup.
	stats?.start(pi);
	observe?.start(pi);
	frontendHost.start();
	frontend.start(pi);

	// §13. The record of every exchange: an entry, not a message, so it never
	// enters the context the model reads.
	pi.registerEntryRenderer("pi-taskforce-ask", (entry, _options, theme) => {
		const data = entry.data as {
			from?: { agentType?: string; agentId?: string };
			questions?: Array<{ prompt?: string }>;
			howAnswered?: string;
			waitedMs?: number;
		};
		const origin = data.from?.agentType;
		const waited = data.waitedMs ? ` after ${Math.round(data.waitedMs / 1000)}s` : "";
		const lines = [
			theme.fg("accent", origin ? `question from ${origin}` : "question"),
			...(data.questions ?? []).map((question) => theme.fg("muted", `  ${question.prompt ?? ""}`)),
			theme.fg("dim", `  ${data.howAnswered ?? ""}${waited}`),
		];
		return new Text(lines.join("\n"), 0, 0);
	});

	// ------------------------------------------------------------- lifecycle

	pi.on("session_start", async (event, ctx) => {
		ctxRef = ctx;
		broker.beginSession();
		broker.useContext(ctx);
		if (!tf.isRoot) {
			const active = new Set(pi.getActiveTools().flatMap(canonicalNames));
			const missing = tf.settings.subagents.sharedTools.filter((name) => !active.has(canonicalName(name)));
			if (missing.length > 0) {
				process.stderr.write(`pi-taskforce: required child tools unavailable: ${missing.join(", ")}\n`);
				ctx.shutdown();
				return;
			}
		}
		currentModel = ctx.model ? { provider: ctx.model.provider, id: ctx.model.id } : null;
		naming.apply(ctx.model);
		modelRegistry = ctx.modelRegistry;
		// §6. A pinned model is checked once, here, against the exact `provider/id`.
		// One that does not resolve is named so it can be fixed, and its children run
		// on the parent's model meanwhile. A child does not repeat the warning.
		tf.modelProblems = modelProblems(tf.catalog.byName.values(), ctx.modelRegistry);
		// §3, §6. A project's own agents and settings are code and are skipped
		// unless the project was trusted on purpose; the user is told how to allow them.
		const skipped = tf.isRoot && !tf.projectTrusted ? projectConfigFiles(tf.cwd) : [];
		if (skipped.length > 0 && ctx.hasUI) {
			ctx.ui.notify(
				[
					"pi-taskforce: this project is not trusted, so its own configuration was not read:",
					...skipped.map((path) => `  ${path}`),
					"Save a trust decision with /trust and restart pi, or start pi with --approve.",
				].join("\n"),
				"warning",
			);
		}
		if (tf.isRoot && tf.modelProblems.length > 0 && ctx.hasUI) {
			ctx.ui.notify(
				[
					"pi-taskforce: these agent types will run on the parent's model until their `model` is fixed:",
					...tf.modelProblems.map((line) => `  ${line}`),
				].join("\n"),
				"warning",
			);
		}
		if (tf.isRoot && tf.catalog.failures.length > 0 && ctx.hasUI) {
			ctx.ui.notify(
				[
					"pi-taskforce: these agent definition files were skipped:",
					...tf.catalog.failures.map((failure) => `  ${failure.path}\n    ${failure.reason}`),
				].join("\n"),
				"warning",
			);
		}
		tf.bindSession(ctx.sessionManager.getSessionId() ?? null, ctx.sessionManager.getSessionFile() ?? null);
		// §9. The children this agent can address are read from its own branch.
		tf.children.load(ctx.sessionManager.getBranch());
		// §16. The frontend is bound only after this session's own identity and
		// child records are known, so a transcript lookup cannot precede them.
		frontendHost.bind(ctx.sessionManager.getSessionId() ?? null);
		frontend.bind(ctx);
		// §7. Worktrees a dead session left behind with no changes are removed.
		if (tf.isRoot && features.subagents) void sweepWorktrees(tf.cwd, tf.settings.worktrees).catch(() => 0);
		// §12. A question an earlier process asked and never finished is offered
		// again, with the draft it had. The widget and the phone bridge are the same
		// ones a live ask uses; only the delivery differs.
		const recovered = broker.restore(ctx);
		if (recovered > 0 && ctx.hasUI) {
			ctx.ui.notify(
				`pi-taskforce: ${recovered} unanswered question${recovered === 1 ? " was" : "s were"} recovered from the previous run. /questions opens ${recovered === 1 ? "it" : "them"}.`,
				"info",
			);
		}
		if (broker.legacyCount > 0 && ctx.hasUI) {
			ctx.ui.notify(
				`pi-taskforce: ${broker.legacyCount} unanswered question${broker.legacyCount === 1 ? "" : "s"} from an older journal cannot be linked to the call that asked it. /questions opens ${broker.legacyCount === 1 ? "it" : "them"} for editing and copying; nothing is sent to the model automatically.`,
				"warning",
			);
		}
		if (tf.shells) {
			const gone = lostShells(ctx.sessionManager.getBranch());
			if (gone.length > 0) {
				for (const { id, title } of gone) pi.appendEntry(SHELL_ENTRY, { id, title, running: false });
				pi.sendMessage(
					{
						customType: SHELL_MESSAGE,
						content: `These background commands ended with the session that started them, and are not running: ${gone.map(({ id, title }) => `${id} (${title})`).join(", ")}. Start again what you still need.`,
						display: true,
						details: { lost: gone.map(({ id }) => id) },
					},
					{ triggerTurn: false },
				);
			}
		}
		if (!tf.isRoot) {
			heartbeat = setInterval(() => {
				refreshShellStatus(tf, ctxRef);
				refreshWaitingStatus(tf, ctxRef);
			}, HEARTBEAT_MS);
			// It must not keep a process alive that has nothing left to do.
			heartbeat.unref();
		}
		costs?.bind(ctx);
		stats?.bind(ctx);
		observe?.bind(ctx);

		tf.buildSupervisor({
			extensionEntry: EXTENSION_ENTRY,
			ownPrompt: promptPlan,
			hooks: {
				registerChild: (record) => tf.children.add(record),
				recordSessionFile: (agentId, path) => tf.children.update(agentId, { sessionFile: path }),
				recordFailed: (agentId, failed) => tf.children.update(agentId, { failed }),
				onConsult: (worker, question) => orchestration.consult(worker, question),
				onIdentityWarning: (message) => {
					try {
						if (ctxRef) warnIdentity(ctxRef, message);
					} catch {
						// A replaced session has no screen left to show it on.
					}
				},
				onAsk: (agentId, pending) => broker.onChildAsk(agentId, pending),
				onRunEnd: (agentId) => {
					// A stopped child's question cannot be answered any more.
					broker.forgetChild(agentId);
					onChange();
					// A finished child is a lifecycle boundary, unlike its stream updates.
					costs?.refresh();
				},
				onUpdate: onChange,
				onActivity: (agentId, event) => observe?.activity(agentId, event),
				hasChildren: () => tf.children.all().length > 0,
			},
			parentModel: () => ({ model: currentModel, thinking: pi.getThinkingLevel() }),
			models: () => modelRegistry,
		});

		if (todos) {
			const dir = sessionTodoDir({ file: ctx.sessionManager.getSessionFile(), id: ctx.sessionManager.getSessionId() });
			// §4. A fork or clone copies the conversation, so it copies the open lists
			// that conversation was working on.
			if (event.reason === "fork" && event.previousSessionFile) {
				copyOpenLists(sessionTodoDir({ file: event.previousSessionFile, id: "" }), dir);
			}
			if (!inherited) promptPlan.appended = buildAppendedPrompt(tf, promptPlan, dir);
			todos.start(dir);
		}
		onChange();
	});

	// §8. A forked child keeps its parent's tool roster, so its prompt and the
	// provider's cache survive, and the allowlist it was given is enforced here on
	// every call instead.
	if (allowed) {
		const names = new Set(withEveryName([...allowed]));
		pi.on("tool_call", async (event) => {
			if (names.has(event.toolName) || canonicalNames(event.toolName).every((name) => allowed.has(name))) return undefined;
			return {
				block: true,
				reason:
					`\`${event.toolName}\` is not one of the tools this subagent may call: ` +
					`${[...allowed].map((name) => naming.name(name as CanonicalTool)).join(", ")}. Do it with those, or say in your report what is left.`,
			};
		});
	}

	pi.on("model_select", async (event, ctx) => {
		currentModel = { provider: event.model.provider, id: event.model.id };
		if (ctx.isIdle()) naming.apply(event.model);
		else renameTo = event.model;
	});

	// §15. Not behind the setting: a session may hold calls from before it changed.
	pi.on("session_before_compact", async (event) => addFileOps(event.preparation));

	pi.on("session_shutdown", async () => {
		ctxRef = null;
		if (heartbeat) clearInterval(heartbeat);
		const shellsClosed = tf.shells?.close();
		todos?.stop();
		costs?.dispose();
		stats?.dispose();
		observe?.dispose();
		// §16. A session going away never turns a pending grouped ask into dialogs.
		broker.beginShutdown();
		frontend.dispose();
		frontendHost.dispose();
		// §12. The last draft reaches the session before it can no longer be
		// written. A graceful close loses no typing; an abrupt kill loses at most
		// the last second of it.
		broker.flushJournal();
		// §13. A question whose session is shutting down is answered as cancelled.
		broker.cancelAll("the session it belonged to is gone");
		// §8. A session shutdown stops this agent's children, and theirs in turn.
		await tf.supervisor?.stopAll("the session it belongs to is shutting down");
		// §7. Their worktrees are settled before the process goes, not left locked.
		await Promise.all(
			tf.children.all().flatMap((child) => (child.worktree ? [settleWorktree(child.worktree).catch(() => "kept")] : [])),
		);
		await shellsClosed;
		tf.supervisor?.cleanUp();
	});

	// -------------------------------------------------------- system prompt

	// §6. Read once, so the prompt stays the same for the provider's cache. A root
	// has none here: its launcher owns its opening.
	const opening = tf.isRoot ? null : chooseIdentity();
	/** The options of the current run, which later extensions may still change. */
	let runOptions: BeforeAgentStartEvent["systemPromptOptions"] | null = null;
	let identityInText = false;
	let identityWarned = false;
	const warnOnce = (ctx: ExtensionContext, problem: string): void => {
		if (identityWarned) return;
		identityWarned = true;
		warnIdentity(ctx, `${IDENTITY_WARNING_PREFIX}subagent \`${tf.self.type}\`: ${problem}`);
	};

	pi.on("before_agent_start", async (event, ctx) => {
		ctxRef = ctx;
		broker.useContext(ctx);
		// §12. A restarted child has a task prompt from its supervisor before its
		// recovered question is answered. Do not let the model run past that
		// unanswered call: the answer is already an RPC dialog waiting on the parent.
		// A failed save fails closed here. An accepted but still queued answer is
		// provisional; the context boundary checks the actual request before the
		// provider, and an explicit cancel is a real result.
		if (!tf.isRoot) {
			const gate = await broker.awaitRecovery(ctx);
			if (!gate.ok) {
				ctx.abort();
				throw new Error(
					`pi-taskforce: the recovered question is not answered in this session: ${gate.reason ?? "unknown reason"}. No model run was started.`,
				);
			}
		}

		// Capture the effective catalog after Pi discovery and earlier resource filtering.
		// Passing individual files retains explicit-only skills without activating them.
		const options = event.systemPromptOptions;
		tf.supervisor?.updateContext({ skillPaths: options.skills.map((skill) => skill.filePath) });

		runOptions = options;
		identityInText = false;
		const skills = naming.skillsSection(options.skills);
		const appended = naming.text(promptPlan.appended);
		// §15. These are sections of pi's prompt. A returned `systemPrompt` would hide
		// what pi and other extensions, such as codemode, add or change after this.
		if (options.forceSystemPrompt === undefined) {
			if (skills) options.sections.skills = skills;
			if (appended) options.sections.taskforce = appended;
			return;
		}
		// Another extension already made the prompt one text, and pi sends no sections then.
		let text = options.forceSystemPrompt;
		if (opening && opening.identity !== null && !options.customPrompt) {
			const replaced = replaceOpeningText(text, opening.identity);
			identityInText = replaced !== null;
			text = replaced ?? text;
		}
		if (skills) {
			const section = `\n<skills>\n${skills}\n</skills>`;
			const own = /\n<skills>\n[\s\S]*?\n<\/skills>/;
			text = own.test(text) ? text.replace(own, () => section) : `${text}\n${section}`;
		}
		if (appended) text += `\n\n${appended}`;
		return { systemPrompt: text };
	});

	// §6. pi records its own opening in the transcript, so a child's identity takes
	// its place in each request, after pi and every extension built the prompt.
	pi.on("context_with_system", (event, ctx) => {
		if (!opening) return;
		if (opening.identity === null) {
			if (opening.problem) warnOnce(ctx, opening.problem);
			return;
		}
		if (runOptions?.forceSystemPrompt !== undefined) {
			// pi sends that text whatever this returns.
			if (!identityInText) warnOnce(ctx, "another extension replaced the whole system prompt, so the identity was not applied.");
			return;
		}
		if (runOptions?.customPrompt || getCurrentSystemMessage(event.messages)?.sections?.preamble !== NATIVE_OPENING) {
			warnOnce(ctx, "the system prompt does not start with pi's own opening, so it was left unchanged and the identity was not applied. Put needed instructions in appendSystemPrompt.");
			return;
		}
		return { messages: replaceOpening(event.messages, opening.identity) };
	});

	// ------------------------------------------------------ when an agent stops

	// §10. A report has reached this agent once its message is in the transcript.
	pi.on("message_end", async (event) => {
		const message = event.message;
		if (message.role === "custom" && message.customType === SHELL_MESSAGE) notices.delivered(message.details);
		if (message.role === "custom" && message.customType === QUESTION_MESSAGE) questionsQueued--;
		if (message.role !== "custom" || message.customType !== REPORT_MESSAGE) return;
		const agentId = (message.details as { agentId?: unknown } | undefined)?.agentId;
		if (typeof agentId === "string") orchestration.reportDelivered(agentId);
	});

	// §12. `/tree` moves the branch. A recovered question is bound to the branch
	// that asked it: leave that branch and it is taken back, not answered into
	// the wrong conversation; come back and it is offered again.
	pi.on("session_tree", async (_event, ctx) => {
		ctxRef = ctx;
		broker.useContext(ctx);
		broker.restore(ctx);
		onChange();
	});

	// §12. A recovered answer is a custom message carrying the call it answers.
	// This hook puts it back where the model expects it: the result of that call,
	// not new user input. A real result wins, and an answer whose call was
	// compacted away stays as ordinary context instead of being guessed at.
	pi.on("context", async (event, ctx) => {
		const messages = projectAskAnswers(event.messages as unknown as ContextMessage[]);
		// §12. The request boundary, after Pi has flushed a queued custom message
		// and before the provider. A recovered child's answer is provisional until
		// this exact request carries the original call's result. `ctx.abort()` is
		// public and stops the provider; throwing alone is swallowed by Pi.
		const problem = broker.requestProblem(messages, ctx);
		if (problem) {
			ctx.abort();
			return messages === (event.messages as unknown) ? undefined : { messages: messages as unknown as typeof event.messages };
		}
		// The messages this request would actually carry are the evidence: a marker
		// on the branch says the answer was visible, and only a later assistant
		// response consumes it. An unrelated in-flight turn cannot provide that.
		broker.noteVisibleAnswers(messages, ctx);
		return messages === (event.messages as unknown) ? undefined : { messages: messages as unknown as typeof event.messages };
	});

	pi.on("turn_end", async (_event, ctx) => {
		ctxRef = ctx;
		broker.flushWake(ctx);
		onChange();
		costs?.refresh();
	});

	// §8, §17. `pi -p` exits when the agent settles, so it waits here for what its
	// subagents and shells still have to say.
	pi.on("agent_before_settle", async (_event, ctx) => {
		// First, because a run that starts while pi exits has a context that throws.
		const busy = (): boolean => orchestration.awaitsReport || (tf.shells?.unsettled ?? false);
		if (!busy() || (ctx.mode !== "print" && ctx.mode !== "json")) return;
		const queued = (): boolean => questionsQueued > 0 || orchestration.reportQueued || ctx.hasPendingMessages();
		// §13. The model has read these and left them open. Nobody else answers, and
		// the child would wait for ever.
		if (!queued()) broker.releaseAsUnattended();
		await notices.wait(() => !busy() || queued());
	});

	pi.on("agent_settled", async (event, ctx) => {
		ctxRef = ctx;
		if (renameTo) naming.apply(renameTo);
		renameTo = null;
		broker.useContext(ctx);
		broker.flushWake(ctx);
		// §10. A run that settles normally has drained its follow-ups. After an abort
		// they stay queued for the next run, so the marks stay too.
		if (!event.aborted) {
			orchestration.forgetQueuedReports();
			questionsQueued = 0;
		}
		notices.settled(event.aborted, ctx);
		onChange();
		costs?.refresh();

		// §13. A root that stops leaves its children's questions waiting, and the
		// turn is the user's.
		if (tf.isRoot) return;

		// §13. A subagent that stops with its own child's question open answers it
		// as unattended; nobody else can reach that question.
		broker.releaseAsUnattended();

		// §8. A child with running children stays up, and their reports wake it.
		// Otherwise it has finished, and its last message is its report.
		if ((tf.supervisor?.liveRuns.length ?? 0) > 0 || orchestration.awaitsReport) return;
		// §17. The same goes for its shells and what they still have to say.
		if (tf.shells?.unsettled || notices.pending) return;
		ctx.shutdown();
	});

	// ----------------------------------------------------------- commands

	if (todos) {
		pi.registerCommand("todos", {
			description: "Print this session's TODO lists",
			handler: async (_args, ctx) => {
				ctxRef = ctx;
				// §5. To the terminal only, never into the messages the model reads.
				ctx.ui.notify(listingText(todos.dir ?? "", todos.refresh()), "info");
				onChange();
			},
		});

		// §4. `/new` starts with no lists. `/new-keep` starts a new session with a
		// copy of this session's open lists. Only plain strings cross the switch: this
		// instance is shut down before `withSession` runs.
		pi.registerCommand("new-keep", {
			description: "Start a new session with a copy of this session's open TODO lists",
			handler: async (_args, ctx) => {
				const from = todos.dir;
				const parentSession = ctx.sessionManager.getSessionFile();
				await ctx.newSession({
					...(parentSession ? { parentSession } : {}),
					withSession: async (next) => {
						if (!from) return;
						const to = sessionTodoDir({
							file: next.sessionManager.getSessionFile(),
							id: next.sessionManager.getSessionId(),
						});
						const copied = copyOpenLists(from, to);
						if (next.hasUI) {
							next.ui.notify(
								copied.length > 0
									? `pi-taskforce: kept ${copied.length} open TODO list(s)`
									: "pi-taskforce: no open TODO lists to keep",
								"info",
							);
						}
					},
				});
			},
		});

		pi.registerShortcut("ctrl+shift+t", {
			description: "pi-taskforce: hide or show the TODO widget",
			handler: async (ctx) => {
				ctxRef = ctx;
				todoWidget?.toggle(ctx);
			},
		});
	}

	if (features.subagents && tf.isRoot) {
		pi.registerCommand("subagents", {
			description: "Stop every subagent",
			getArgumentCompletions: (prefix) =>
				["stop"].filter((value) => value.startsWith(prefix)).map((value) => ({ value, label: value })),
			handler: async (args, ctx) => {
				ctxRef = ctx;
				if (args.trim().toLowerCase() !== "stop") {
					ctx.ui.notify("pi-taskforce: usage: /subagents stop", "info");
					return;
				}
				const stopped = await tf.supervisor?.stopAll("stopped by the user");
				ctx.ui.notify(`pi-taskforce: stopped ${stopped ?? 0} subagent run(s).`, "info");
				onChange();
			},
		});

		pi.registerShortcut("alt+s", {
			description: "pi-taskforce: stop every subagent",
			handler: async (ctx) => {
				ctxRef = ctx;
				const stopped = await tf.supervisor?.stopAll("stopped by the user");
				ctx.ui.notify(`pi-taskforce: stopped ${stopped ?? 0} subagent run(s).`, "info");
				onChange();
			},
		});
	}

	if (tf.shells) {
		const shells = tf.shells;
		pi.registerCommand("shells", {
			description: "List the background commands; /shells stop <id> or /shells stop all ends them",
			getArgumentCompletions: (prefix) =>
				["stop all", ...shells.running.map((shell) => `stop ${shell.id}`)]
					.filter((value) => value.startsWith(prefix))
					.map((value) => ({ value, label: value })),
			handler: async (args, ctx) => {
				ctxRef = ctx;
				const running = shells.running;
				const [action, id] = args.trim().split(/\s+/);
				if (!action) {
					const lines = running.map((shell) => `${shell.id}  ${shell.title}  ${outcome(shell)}\n    ${shell.file}`);
					ctx.ui.notify(lines.length > 0 ? lines.join("\n") : "pi-taskforce: no background command is running.", "info");
					return;
				}
				const chosen = id === "all" ? running : running.filter((shell) => shell.id === id);
				if (action !== "stop" || chosen.length === 0) {
					ctx.ui.notify("pi-taskforce: usage: /shells [stop <id>|stop all]", "info");
					return;
				}
				// The model did not do this, so it is told.
				await Promise.all(chosen.map((shell) => shells.stop(shell, "the user stopped it", { notify: true })));
				ctx.ui.notify(`pi-taskforce: stopped ${chosen.length} background command${chosen.length === 1 ? "" : "s"}.`, "info");
			},
		});
	}

	// §12. A question can be put away to read the transcript behind it. This
	// brings it back with every answer and its position intact.
	pi.registerShortcut("alt+q", {
		description: "pi-taskforce: show the question that was put away",
		handler: async (ctx) => {
			ctxRef = ctx;
			broker.useContext(ctx);
			if (broker.reopen()) return;
			if (await broker.showRecovered(ctx)) return;
			if (await broker.showWaiting(ctx)) return;
			ctx.ui.notify("pi-taskforce: no question is waiting.", "info");
		},
	});

	if (features.ask) {
		pi.registerCommand("questions", {
			description: "Show a waiting, recovered or put-away question; /questions continue resumes a saved answer",
			handler: async (args, ctx) => {
				ctxRef = ctx;
				broker.useContext(ctx);
				if (args.trim() === "continue") {
					const sent = broker.continueAnswered(ctx);
					if (sent === 0) {
						ctx.ui.notify(
							"pi-taskforce: no answered ask is waiting to continue. A continuation may already have started.",
							"info",
						);
					}
					return;
				}
				if (args.trim()) {
					ctx.ui.notify("pi-taskforce: usage: /questions [continue]", "info");
					return;
				}
				if (broker.reopen()) return;
				if (await broker.showRecovered(ctx)) return;
				if (await broker.showWaiting(ctx)) return;
				ctx.ui.notify("pi-taskforce: no question is waiting.", "info");
			},
		});
	}

	// Reports and questions are shown in the transcript under their own label.
	for (const customType of [REPORT_MESSAGE, QUESTION_MESSAGE, SHELL_MESSAGE]) {
		pi.registerMessageRenderer(customType, (message, _options, theme) => {
			const body = typeof message.content === "string" ? message.content : "";
			return new Text(theme.fg("muted", body), 0, 0);
		});
	}
	// §12. The canonical answer is the model's tool result; the user sees it as
	// the answer that was recovered, not as a question card.
	pi.registerMessageRenderer(ANSWER_ENTRY, (message, _options, theme) => {
		const body = typeof message.content === "string" ? message.content : "";
		return new Text(theme.fg("muted", body), 0, 0);
	});
}

// --------------------------------------------------------------- helpers

/** §14. The status line counts the questions waiting on this agent. */
function refreshQuestionStatus(ctx: ExtensionContext | null, count: number, hidden: number): void {
	if (!ctx?.hasUI) return;
	const parts: string[] = [];
	if (hidden > 0) parts.push(`${hidden} question${hidden === 1 ? "" : "s"} put away · Alt+Q to open`);
	if (count > 0) parts.push(`${count} question${count === 1 ? "" : "s"} waiting`);
	ctx.ui.setStatus("pi-taskforce-questions", parts.length > 0 ? parts.join(" · ") : undefined);
}

/** §17. How many background commands run. In a subagent it also shows its parent that it is alive. */
function refreshShellStatus(tf: Taskforce, ctx: ExtensionContext | null): void {
	const running = tf.shells?.running ?? [];
	if (!ctx || (running.length === 0 && !shellStatusShown)) return;
	shellStatusShown = running.length > 0;
	const text = `${running.length} background command${running.length === 1 ? "" : "s"}`;
	ctx.ui.setStatus("pi-taskforce-shells", running.length === 0 ? undefined : tf.isRoot ? text : `${text}: ${running.map(outcome).join(", ")}`);
}
let shellStatusShown = false;

/**
 * §8. Tells the parent of this subagent that it waits for its own subagents. Each
 * level reports only on its direct children: one that hangs is stopped by its own
 * parent, and this status ends with it.
 */
function refreshWaitingStatus(tf: Taskforce, ctx: ExtensionContext | null): void {
	if (tf.isRoot || !ctx) return;
	const running = tf.supervisor?.liveRuns.length ?? 0;
	if (running === 0 && !waitingStatusShown) return;
	waitingStatusShown = running > 0;
	ctx.ui.setStatus("pi-taskforce-waiting", running === 0 ? undefined : `waiting for ${running} subagent${running === 1 ? "" : "s"}`);
}
let waitingStatusShown = false;

/** §17. Shells this branch started whose end it never recorded: they went with their process. */
function lostShells(branch: readonly unknown[]): Array<{ id: string; title: string }> {
	const open = new Map<string, string>();
	for (const entry of branch as Array<{ type?: string; customType?: string; data?: { id?: unknown; title?: unknown; running?: unknown } }>) {
		if (entry.type !== "custom" || entry.customType !== SHELL_ENTRY || typeof entry.data?.id !== "string") continue;
		if (entry.data.running) open.set(entry.data.id, String(entry.data.title ?? ""));
		else open.delete(entry.data.id);
	}
	return [...open].map(([id, title]) => ({ id, title }));
}

const RUN_WIDGET_KEY = "pi-taskforce-runs";
let lastRunWidget: string | null = null;

/**
 * §14. While children run, a widget says what each one is doing: silence
 * otherwise reads as stuck. It is a view over the runs and holds no state.
 */
function refreshRunWidget(tf: Taskforce, ctx: ExtensionContext | null): void {
	if (!ctx?.hasUI) return;
	const runs = tf.supervisor?.liveRuns ?? [];
	if (runs.length === 0) {
		if (lastRunWidget === null) return;
		lastRunWidget = null;
		ctx.ui.setWidget(RUN_WIDGET_KEY, undefined);
		return;
	}
	const theme = ctx.ui.theme;
	const lines = [theme.fg("dim", "── subagents ──")];
	for (const { agentId, run } of runs) {
		const usage = run.contextUsage;
		const bits = [
			run.activity,
			`${Math.round(run.durationMs / 1000)}s`,
			`${run.toolCallCount} tool call(s)`,
			usage.percent !== null ? `${usage.percent}% context` : null,
		].filter(Boolean);
		lines.push(`${theme.fg("accent", agentId.slice(0, 8))} ${theme.fg("muted", bits.join(" • "))}`);
		const recent = run.recentToolCalls;
		if (recent.length > 0) lines.push(`  ${theme.fg("dim", recent.join(" → "))}`);
	}
	const drawn = lines.join("\n");
	if (drawn === lastRunWidget) return;
	lastRunWidget = drawn;
	ctx.ui.setWidget(RUN_WIDGET_KEY, lines);
}

/**
 * §15. The blocks this extension appends, with the placement block last: it is
 * the block most likely to differ between two runs of the same agent, and
 * keeping it last leaves the longest identical prefix for the provider's cache.
 */
function buildAppendedPrompt(tf: Taskforce, plan: InheritedPrompt, todoDirectory: string | null): string {
	const blocks: string[] = [];
	if (todoDirectory) blocks.push(prompts.todoBlock(todoDirectory));
	if (plan.subagentText) blocks.push(prompts.ORCHESTRATION_BLOCK);
	if (tf.features.subagents || !tf.isRoot) {
		blocks.push(
			prompts.placementBlock({
				depth: tf.depth,
				maxDepth: tf.maxDepth,
				parentUuid: tf.identity?.parentId ?? null,
				canSpawn: plan.registerRoster,
			}),
		);
	}
	return blocks.filter((block) => block.length > 0).join("\n\n");
}

/** §6. `pi -p` and JSON mode have no screen, and their stdout is the result. */
function warnIdentity(ctx: ExtensionContext, message: string): void {
	if (ctx.hasUI) ctx.ui.notify(message, "warning");
	else process.stderr.write(`${message}\n`);
}
