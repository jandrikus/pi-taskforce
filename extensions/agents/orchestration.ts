/**
 * §7–§11. Firing children, hearing back from them, and closing them.
 */

import { randomUUID } from "node:crypto";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { delegationProblem, type AgentDefinition } from "./definitions.js";
import type { ChildRun, RunOutcome } from "./child.js";
import type { AgentId, AgentRecord } from "./records.js";
import type { ChildStatus, SpawnControls } from "./supervisor.js";
import { isWorker } from "../tools/consult.js";
import type { Taskforce } from "../runtime.js";
import { continueMessage, describeLaunch } from "../prompts/index.js";
import {
	checkoutTop, createWorktree, ensureWorktree, settleWorktree, worktreeGoalNote, worktreeNote, type ChildWorktree,
} from "./worktree.js";

/** §10. A report longer than the cap is cut, and the cut says so. */
const REPORT_CAP = 40_000;

export const REPORT_MESSAGE = "pi-taskforce-report";

/**
 * What a spawn returns: the model-facing text, plus the started child's record
 * for structured tool details. `child` is null when the start was refused.
 */
export interface SpawnOutcome {
	text: string;
	child: AgentRecord | null;
}

/** §10. What a parent is told about when a report reaches it. */
const REPORT_TIMING =
	"Its report arrives as a message once it finishes and your current turn has ended. While you keep " +
	"calling tools the report waits, so do not poll or sleep for it: end your turn if there is nothing else to do.";

export class Orchestration {
	/**
	 * §10. Children whose report has been handed to pi but has not reached this
	 * agent yet. A follow-up waits for the current run to end, so a child can be
	 * idle with its report still queued.
	 */
	private readonly queuedReports = new Set<AgentId>();
	/** §10. Runs that go on, or whose report has not been handed to pi yet. */
	private readonly unreported = new Set<ChildRun>();
	private readonly consulting = new Set<AgentId>();
	private readonly messaging = new Set<AgentId>();

	constructor(
		private readonly pi: ExtensionAPI,
		private readonly tf: Taskforce,
		private readonly onChange: () => void,
	) {}

	private get supervisor() {
		const supervisor = this.tf.supervisor;
		if (!supervisor) throw new Error("pi-taskforce: the supervisor is not ready");
		return supervisor;
	}

	// ------------------------------------------------------------- spawning

	async spawn(definition: AgentDefinition, goal: string, controls: SpawnControls): Promise<SpawnOutcome> {
		const refusal = this.supervisor.checkSpawnable(definition.name);
		if (refusal) return { text: refusal, child: null };

		const problem = delegationProblem(definition);
		if (problem) return { text: problem, child: null };

		const self = this.tf.self;
		if (controls.advisor !== undefined) {
			const advisor = this.tf.children.get(controls.advisor);
			if (controls.fork || !isWorker(definition.name) || advisor?.type !== "design-advisor" || advisor.parentUuid !== self.uuid) {
				return {
					text: "An advisor grant requires a non-forked worker or worker-sol and your own direct design-advisor child.",
					child: null,
				};
			}
		}
		const childId = randomUUID();
		let worktree: ChildWorktree | undefined;
		if (controls.worktree) {
			const name = controls.worktreeName ?? `${definition.name}-${childId.slice(0, 8)}`;
			const made = await createWorktree(this.tf.cwd, name, this.tf.settings.worktrees);
			if (typeof made === "string") return { text: made, child: null };
			worktree = made;
			goal = `${goal}\n\n${worktreeGoalNote(made, await checkoutTop(this.tf.cwd))}`;
		}
		const child: AgentRecord = {
			...(controls.advisor ? { advisor: controls.advisor } : {}),
			...(worktree ? { worktree } : {}),
			uuid: childId,
			parentUuid: self.uuid,
			type: definition.name,
			failed: false,
			sessionFile: null,
			spawnedAt: Date.now(),
			depth: self.depth + 1,
			forked: controls.fork,
		};

		let run: ChildRun;
		try {
			({ run } = await this.supervisor.spawn({ definition, goal, args: {}, controls }, child));
		} catch (error) {
			if (worktree) await settleWorktree(worktree);
			throw error;
		}
		this.onChange();

		// §6. The launch facts are stated here, once, so neither side has to probe
		// for the model it ended up on.
		const launch = describeLaunch(run.model, run.thinking);
		const onLaunch = launch ? ` on ${launch}` : "";

		const address = addressingBlock(child.uuid, definition.name, this.tf.toolName);
		const unresolved = this.supervisor.unresolved.splice(0);
		const missing =
			unresolved.length > 0
				? `These extensions named by the \`${definition.name}\` definition could not be found, so they ` +
					`were not loaded into it: ${unresolved.join(", ")}.`
				: null;

		this.deliverLater(child, definition, run);
		const text = [
			`Started ${definition.name} as \`${child.uuid}\`${onLaunch}.`,
			worktree ? `It works in the git worktree ${worktree.path} on branch \`${worktree.branch}\`.` : null,
			address,
			REPORT_TIMING,
			missing,
		]
			.filter(Boolean)
			.join("\n\n");
		// The run has begun, so its session file is recorded by now when it has one.
		return { text, child: this.tf.children.get(child.uuid) ?? child };
	}

	// -------------------------------------------------------------- reports

	private deliverLater(child: AgentRecord, definition: AgentDefinition, run: ChildRun): void {
		this.unreported.add(run);
		void run
			.waitForEnd()
			.then(async (outcome) => {
				const tree = this.tf.children.get(child.uuid)?.worktree ?? child.worktree;
				const note = tree ? worktreeNote(tree, await settleWorktree(tree)) : null;
				this.deliverReport(child, definition, outcome, describeLaunch(run.model, run.thinking), note);
			})
			.catch(() => {})
			.finally(() => this.unreported.delete(run));
	}

	/**
	 * §10. A report waits for the parent's current run to finish and never cuts
	 * into it; when the parent is idle, it starts a turn.
	 */
	private deliverReport(
		child: AgentRecord,
		definition: AgentDefinition,
		outcome: RunOutcome,
		launch: string | null,
		note: string | null = null,
	): void {
		this.queuedReports.add(child.uuid);
		this.pi.sendMessage(
			{
				customType: REPORT_MESSAGE,
				content: this.buildReport(child, definition, outcome, launch, note),
				display: true,
				details: { agentId: child.uuid, type: definition.name, failed: outcome.failed },
			},
			{ deliverAs: "followUp", triggerTurn: true },
		);
		this.onChange();
	}

	/**
	 * §10. The report is the child's last message, preceded by how the run ended
	 * when that was anything but a normal finish. A run that failed or was
	 * stopped still hands over what it wrote last.
	 */
	buildReport(
		child: AgentRecord,
		definition: AgentDefinition,
		outcome: RunOutcome,
		launch: string | null = null,
		note: string | null = null,
	): string {
		const onLaunch = launch ? ` on ${launch}` : "";
		const parts: string[] = [`Report from ${definition.name} \`${child.uuid}\`${onLaunch}.`];

		if (outcome.failed) {
			const usage = outcome.usage;
			const window = usage.contextWindow ? ` of ${usage.contextWindow}` : "";
			const percent = usage.percent !== null ? ` (${usage.percent}%)` : "";
			parts.push(
				`This run failed: ${outcome.reason ?? "the run stopped unexpectedly"}. ` +
					`Context use was ${usage.tokens ?? "unknown"}${window} tokens${percent}.`,
			);
			if (outcome.errorOutput) {
				parts.push(`What its process wrote to stderr:\n${outcome.errorOutput.slice(-2000)}`);
			}
		} else if (outcome.reason) {
			parts.push(`This run was stopped: ${outcome.reason}.`);
		}

		if (outcome.result !== null) {
			const lead = outcome.failed || outcome.reason ? "What it wrote last:\n\n" : "";
			parts.push(`${lead}${cut(outcome.result, this.tf.toolName)}`);
		} else {
			parts.push(
				`It wrote no message. Ask it with ${this.tf.toolName("messageSubagent")} what it found, or close it and decide what to do instead.`,
			);
		}
		if (note) parts.push(note);
		return parts.join("\n\n");
	}

	// -------------------------------------------------------------- children

	/** §9. Every child this agent spawned, from its own session. */
	children(): AgentRecord[] {
		return this.tf.children.all();
	}

	/** §9. An agent addresses only the children it spawned itself. */
	findChild(uuid: string): AgentRecord | string {
		return (
			this.tf.children.get(uuid) ??
			`\`${uuid}\` is not one of your subagents. Use \`${this.tf.toolName("listSubagents")}\` to find the right uuid.`
		);
	}

	statusOf(record: AgentRecord): ChildStatus {
		return this.supervisor.statusOf(record);
	}

	/** §10. Whether this child's report is waiting for the current run to end. */
	hasQueuedReport(uuid: AgentId): boolean {
		return this.queuedReports.has(uuid);
	}

	/** §10. Whether a report is still to come. */
	get awaitsReport(): boolean {
		return this.unreported.size > 0;
	}

	/** §10. Whether a report waits for the current run to end. */
	get reportQueued(): boolean {
		return this.queuedReports.size > 0;
	}

	/** §10. The report has reached this agent's messages. */
	reportDelivered(uuid: AgentId): void {
		if (this.queuedReports.delete(uuid)) this.onChange();
	}

	/**
	 * §10. Called when this agent settles with nothing left to deliver. A report
	 * still marked queued then was dropped with the queue, and is not coming.
	 */
	forgetQueuedReports(): void {
		if (this.queuedReports.size === 0) return;
		this.queuedReports.clear();
		this.onChange();
	}

	/** §9. Closing stops the child. It stays idle and can be woken by a message. */
	async close(child: AgentRecord, reason: string): Promise<string> {
		const stopped = await this.supervisor.close(child, reason);
		this.onChange();
		const name = `${child.type ?? "subagent"} \`${child.uuid}\``;
		return stopped
			? `Closed ${name}. It is idle now, and can be woken again with ${this.tf.toolName("messageSubagent")}.`
			: `${name} was not running. It stays idle, and can be woken again with ${this.tf.toolName("messageSubagent")}.`;
	}

	/** The caller identity is bound to its RPC process, never supplied by the worker. */
	async consult(workerId: AgentId, question: string): Promise<string> {
		const worker = this.tf.children.get(workerId);
		const advisor = worker?.advisor ? this.tf.children.get(worker.advisor) : null;
		if (!worker || !isWorker(worker.type) || worker.forked || worker.parentUuid !== this.tf.self.uuid ||
			advisor?.type !== "design-advisor" || advisor.parentUuid !== this.tf.self.uuid) return "No advisor grant for this worker.";
		if (!question.trim() || question.length > 16000) return "Provide a question of 1 to 16000 characters.";
		const id = advisor.uuid;
		if (this.consulting.has(id) || this.messaging.has(id) || this.supervisor.runFor(id)?.isRunning) {
			return "The advisor is busy. Your question was not sent; retry after it finishes.";
		}
		this.consulting.add(id);
		try {
			const definition = this.tf.catalog.byName.get("design-advisor") ?? null;
			const sent = await this.supervisor.messageChild(advisor, definition,
				`Design question from worker ${workerId}. Reply directly in your final message. If you need clarification, state what is missing in that reply rather than asking a question back.\n\n${question}`, continueMessage());
			const run = this.supervisor.runFor(id);
			if (!sent.restarted || !run) return `Could not consult advisor: ${sent.error ?? "no consultation started"}`;
			const outcome = await run.waitForEnd();
			if (outcome.failed || outcome.reason || !outcome.result) return `No advisor reply: ${outcome.reason ?? "run ended without an answer"}.`;
			return cut(outcome.result, this.tf.toolName);
		} finally { this.consulting.delete(id); }
	}

	/** §9. Steering, resuming or waking a child. */
	async message(child: AgentRecord, body: string): Promise<string> {
		const definition = child.type ? (this.tf.catalog.byName.get(child.type) ?? null) : null;
		const wasRunning = this.supervisor.runFor(child.uuid)?.isRunning ?? false;
		// §10. Restarting a child whose report is still queued would send a second
		// report, and the parent has not read the first yet.
		if (!wasRunning && this.queuedReports.has(child.uuid)) {
			return (
				`\`${child.uuid}\` has finished, and its report is queued: it reaches you when your current turn ` +
				"ends. Your message was not sent. End your turn to read the report, then message it if you still need to."
			);
		}
		const resume = wasRunning ? null : continueMessage();
		if (!wasRunning && child.worktree) {
			const tree = await ensureWorktree(child.worktree);
			if (typeof tree === "string") return `That message could not be delivered: ${tree}.`;
			if (tree.base !== child.worktree.base) this.tf.children.update(child.uuid, { worktree: tree });
			child = this.tf.children.get(child.uuid) ?? { ...child, worktree: tree };
		}

		if (this.consulting.has(child.uuid)) return "The advisor is answering a worker consultation. Your message was not sent.";
		if (child.type === "design-advisor") {
			if (this.messaging.has(child.uuid)) return "An advisor message is already being delivered.";
			this.messaging.add(child.uuid);
		}
		const result = await this.supervisor.messageChild(child, definition, body, resume)
			.finally(() => this.messaging.delete(child.uuid));
		this.onChange();
		if (!result.delivered) {
			return `That message could not be delivered: ${result.error ?? "the subagent could not be started"}.`;
		}
		if (result.restarted) {
			// The restarted run reports back like a fresh spawn does.
			const run = this.supervisor.runFor(child.uuid);
			if (run && definition) this.deliverLater(child, definition, run);
			const launch = run ? describeLaunch(run.model, run.thinking) : null;
			return (
				`\`${child.uuid}\` had stopped, so it was restarted from its own transcript and given your ` +
				"message after a note asking it to read back over its restored context." +
				(launch ? ` It runs on ${launch}.` : "") +
				` ${REPORT_TIMING}`
			);
		}
		return `Your message is queued in \`${child.uuid}\`. It reads it at its next step, so do not wait for it.`;
	}
}

/** §7. The uuid, and the tools the child can be addressed with. */
function addressingBlock(childId: AgentId, type: string, toolName: Taskforce["toolName"]): string {
	return (
		`Its uuid is \`${childId}\`. Use \`${toolName("messageSubagent")}\` to steer it or ask a follow-up, and ` +
		`\`${toolName("closeSubagent")}\` to stop it. \`${toolName("listSubagents")}\` finds this ${type} again.`
	);
}

function cut(body: string, toolName: Taskforce["toolName"]): string {
	if (body.length <= REPORT_CAP) return body;
	return (
		`${body.slice(0, REPORT_CAP)}\n\n` +
		"[The report was cut here, so whatever came after is missing. The subagent is idle, not gone: " +
		`message it with ${toolName("messageSubagent")} and ask for the rest.]`
	);
}
