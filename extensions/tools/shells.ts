/**
 * §17. `bash` and the tools that go with it.
 *
 * Pi's own definition runs the command, so its environment, truncation and
 * display stay the same. Only waiting for the end is decided here.
 */

import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

import {
	type BashOperations,
	createBashToolDefinition,
	createLocalBashOperations,
	type ExtensionContext,
	truncateTail,
} from "@earendil-works/pi-coding-agent";
import { type TSchema, Type } from "typebox";

import type { AnyTool } from "../naming/files.js";
import type { ToolRegistrar } from "../naming/naming.js";
import type { CanonicalTool } from "../naming/names.js";
import { duration, outcome, type Shell, type Shells } from "../shells/shells.js";

const DEFAULT_WAIT_S = 120;
const MAX_WAIT_S = 600;
const MONITOR_S = 300;
const MAX_MONITOR_S = 3600;
const READ_BYTES = 50 * 1024;
/** With nobody there to stop it, a forgotten command must not keep the process alive for ever. */
export const UNATTENDED_LIMIT_S = 1800;

export interface ShellToolOptions {
	cwd: string;
	shells: Shells;
	toolName: (tool: CanonicalTool) => string;
	/** Pi's `shellPath` and `shellCommandPrefix`, read when a command starts. */
	pi: () => { shellPath?: string; commandPrefix?: string };
	/** This process ends by itself once the model is done, and waits for its shells. */
	unattended: (ctx: ExtensionContext) => boolean;
}

function text(body: string, isError = false) {
	return { content: [{ type: "text" as const, text: body }], details: undefined, ...(isError ? { isError } : {}) };
}

function seconds(value: unknown, fallback: number, max: number): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.min(value, max) : fallback;
}

function workingDir(base: string, given: unknown): string {
	if (typeof given !== "string" || !given.trim()) return base;
	const path = given.trim();
	return resolve(base, path === "~" || path.startsWith("~/") ? join(homedir(), path.slice(1)) : path);
}

export const BASH_DESCRIPTION =
	"Run a shell command and return its output, stdout and stderr together. Every call starts in the session's folder; " +
	"shell state does not carry over. The output is cut to its last 2000 lines or 50KB, and a longer one is saved to a file.\n\n" +
	`A command that is still running after its timeout (${DEFAULT_WAIT_S} seconds by default, at most ${MAX_WAIT_S}) is not stopped: ` +
	"it moves to the background. You get a message when a background command ends, so keep working or end your turn, and " +
	"do not poll, sleep or start it again.";

export const BACKGROUND_DESCRIPTION =
	"Run the command in the background and return at once. Use it when you do not need the result right away. You get a " +
	"message when it ends, so no `&`, no sleep and no polling. For one message when something is ready, give a command that ends then, " +
	"for example `until grep -q Ready dev.log; do sleep 0.5; done`.";

export const TIMEOUT_DESCRIPTION =
	"to wait before the command moves to the background. With run_in_background it is how long the command may run before it is stopped; " +
	"leave it out for a server or another command that has to stay up";

export const MONITOR_DESCRIPTION =
	"Watch something in the background: each line the command writes to stdout reaches you as a message, while you keep working or " +
	"after your turn. Such a message is not a reply from the user.\n\n" +
	"Use it for something that happens more than once, for example `tail -f app.log | grep --line-buffered -E \"ERROR|Traceback\"`, or a loop " +
	"that prints what changed. To be told once that something is done, run a command that ends then with `bash` in the background.\n\n" +
	"- Print only lines you would act on. Lines within 200ms are one message, and a monitor that prints too much is stopped.\n" +
	"- Match every way it can end, not only success: a crash that prints nothing looks like nothing happened.\n" +
	"- Each stage of a pipe must flush every line: `grep --line-buffered`, `awk` with `fflush()`, and no `head`.\n" +
	"- In a loop, survive a failed request (`|| true`) and sleep 30 seconds or more between calls to a remote service.\n" +
	"- stderr goes to the output file only. Add `2>&1` to a command whose errors you want to see.\n\n" +
	"The watch ends when the command does, or after its timeout; you are told, and can start it again.";

export function registerShellTools(pi: ToolRegistrar, options: ShellToolOptions): void {
	const { shells, toolName } = options;
	const add = (tool: AnyTool) =>
		// Which of them are on follows from `bash` and the model (`naming/naming.ts`).
		pi.registerTool({ ...tool, defaultActive: false } as Parameters<ToolRegistrar["registerTool"]>[0]);

	/** Run Pi's bash tool with a shell of ours behind it. `wait` decides when the call returns. */
	async function run(
		call: Parameters<AnyTool["execute"]>,
		request: { command: string; title: string; kind: Shell["kind"]; dir: unknown },
		wait: (shell: Shell) => Promise<void>,
	): Promise<{ shell: Shell; result: Awaited<ReturnType<AnyTool["execute"]>> }> {
		const [id, , signal, onUpdate, ctx] = call;
		const cwd = workingDir(ctx?.cwd ?? options.cwd, request.dir);
		const settings = options.pi();
		const local = createLocalBashOperations(settings);
		let shell: Shell | null = null;
		const operations: BashOperations = {
			async exec(command, _cwd, { onData, env }) {
				if (signal?.aborted) throw new Error("aborted");
				if (!existsSync(cwd) || !statSync(cwd).isDirectory()) throw new Error(`Working directory does not exist: ${cwd}\nCannot execute bash commands.`);
				const started = shells.start({ operations: local, command, cwd, env, onData, title: request.title, kind: request.kind });
				shell = started;
				const abort = () => void shells.stop(started, "the call was cancelled");
				signal?.addEventListener("abort", abort, { once: true });
				try {
					await wait(started);
				} finally {
					signal?.removeEventListener("abort", abort);
				}
				if (started.background) return { exitCode: 0 };
				if (signal?.aborted) throw new Error("aborted");
				if (started.exitCode === null) throw new Error(started.reason ?? "the command did not start");
				return { exitCode: started.exitCode };
			},
		};
		const tool = createBashToolDefinition(options.cwd, { ...settings, operations });
		const result = await tool.execute(id, { command: request.command }, signal, onUpdate, ctx);
		return { shell: shell!, result };
	}

	const base = createBashToolDefinition(options.cwd) as AnyTool;
	add({
		...base,
		description: BASH_DESCRIPTION,
		promptGuidelines: [
			...(base.promptGuidelines ?? []),
			"Run a long command with `bash` in the background and go on with other work, or end your turn. You get a message when it ends: never poll or sleep for it.",
		],
		parameters: Type.Object({
			command: Type.String({ description: "Shell command to execute" }),
			description: Type.Optional(Type.String({ description: "What the command does, in 5-10 plain words" })),
			timeout: Type.Optional(Type.Number({ description: `Seconds ${TIMEOUT_DESCRIPTION}` })),
			run_in_background: Type.Optional(Type.Boolean({ description: BACKGROUND_DESCRIPTION })),
		}) as TSchema,
		async execute(...call) {
			const [, params, , , ctx] = call;
			const limit = options.unattended(ctx) ? UNATTENDED_LIMIT_S * 1000 : null;
			const title = String(params.description || params.command).trim().split("\n")[0]!.slice(0, 120);
			const waitS = seconds(params.timeout, DEFAULT_WAIT_S, MAX_WAIT_S);
			const { shell, result } = await run(call, { command: params.command, title, kind: "command", dir: params.workdir }, async (shell) => {
				if (params.run_in_background) {
					const own = seconds(params.timeout, 0, Number.MAX_SAFE_INTEGER) * 1000;
					// Longer than a timer can count is no limit at all.
					shells.toBackground(shell, own > 0 && own < 2 ** 31 ? own : limit);
					return;
				}
				let timer: ReturnType<typeof setTimeout> | undefined;
				await Promise.race([shell.ended, new Promise((done) => (timer = setTimeout(done, waitS * 1000)))]);
				clearTimeout(timer);
				shells.toBackground(shell, limit);
			});
			if (!shell.background) return result;
			const how = params.run_in_background
				? `Running in the background with ID ${shell.id}.`
				: `Still running after ${duration(waitS * 1000)}, so it moved to the background with ID ${shell.id}. It has not been stopped: do not start it again.`;
			const note =
				`${how} Its output goes to ${shell.file}. You will get a message when it ends. ` +
				(options.unattended(ctx) ? "This session stays open until then, so stop it when you no longer need it. " : "") +
				(stopper(toolName) === "readShell"
					? `Read or stop it with ${toolName("readShell")}.`
					: `${params.polls ? `Read it with ${toolName("readShell")}. ` : ""}Stop it with ${toolName("stopShell")}.`);
			const so = params.run_in_background ? "" : (result.content[0] as { text?: string } | undefined)?.text ?? "";
			return {
				content: [{ type: "text" as const, text: so && so !== "(no output)" ? `${so.trimEnd()}\n\n${note}` : note }],
				details: { ...(result.details as object | undefined), shell: shell.id },
			};
		},
	});

	add({
		name: "monitor",
		label: "Monitor",
		description: MONITOR_DESCRIPTION,
		promptSnippet: "Get a message for each line a background command prints",
		parameters: Type.Object({
			description: Type.String({ description: "What you are watching, in a few words. It is shown in every message" }),
			command: Type.String({ description: "Shell command. Each line it writes to stdout is an event" }),
			timeout: Type.Optional(Type.Number({ description: `Seconds until the watch ends. Default ${MONITOR_S}, at most ${MAX_MONITOR_S}` })),
		}),
		async execute(...call) {
			const [, params] = call;
			const limitS = seconds(params.timeout, MONITOR_S, MAX_MONITOR_S);
			const title = String(params.description).trim().slice(0, 120);
			const { shell } = await run(call, { command: params.command, title, kind: "monitor", dir: undefined }, async (shell) =>
				shells.toBackground(shell, limitS * 1000),
			);
			return text(
				`Watching with ID ${shell.id} for at most ${duration(limitS * 1000)}. Each event and the end reach you as a message, so keep working ` +
					`or end your turn; do not poll or sleep. An event is not a reply from the user. Stop it with ${toolName(stopper(toolName))}.`,
			);
		},
	});

	add({
		name: "readShell",
		label: "Read shell",
		description: "Read what a background command has written since the last read, and how it is doing.",
		parameters: Type.Object({
			shell: Type.String({ description: "The ID of the background command" }),
			wait: Type.Optional(Type.Number({ description: "Seconds to wait for the command to end first" })),
		}),
		async execute(_id, params, signal, _onUpdate, ctx) {
			const shell = shells.find(String(params.shell));
			if (!shell) return text(unknown(shells, params.shell), true);
			if (params.interrupt) await shells.stop(shell, "you stopped it");
			const until = Date.now() + seconds(params.wait, 0, MAX_WAIT_S) * 1000;
			// A message from the user or a subagent ends the wait early.
			while (shell.status === "running" && Date.now() < until && !signal?.aborted && !ctx.hasPendingMessages()) {
				let timer: ReturnType<typeof setTimeout> | undefined;
				await Promise.race([shell.ended, new Promise((done) => (timer = setTimeout(done, Math.min(250, until - Date.now()))))]);
				clearTimeout(timer);
			}
			const { text: output, skipped } = shells.read(shell, READ_BYTES);
			const cut = truncateTail(output);
			const left = skipped > 0 || cut.truncated ? `[Earlier output left out. Full output: ${shell.file}]\n` : "";
			return text(`${left}${cut.content.trimEnd() || "(no new output)"}\n\n[Shell ${shell.id} ${outcome(shell)}]`);
		},
	});

	add({
		name: "stopShell",
		label: "Stop shell",
		description: "Stop a background command or a monitor, and everything it started.",
		parameters: Type.Object({ shell: Type.String({ description: "The ID of the background command or monitor" }) }),
		async execute(_id, params) {
			return stopShell(shells, String(params.shell));
		},
	});
}

/** GPT stops a shell with the tool it reads one with. */
function stopper(toolName: ShellToolOptions["toolName"]): "readShell" | "stopShell" {
	return toolName("readShell") === "write_stdin" ? "readShell" : "stopShell";
}

function unknown(shells: Shells, id: unknown): string {
	const running = shells.running.map((shell) => `${shell.id} (${shell.title})`);
	return `There is no background command with ID ${String(id)}. ${running.length > 0 ? `Running: ${running.join(", ")}.` : "None is running."}`;
}

export async function stopShell(shells: Shells, id: string) {
	const shell = shells.find(id);
	if (!shell) return text(unknown(shells, id), true);
	if (shell.status !== "running") return text(`"${shell.title}" had already ended: ${outcome(shell)}. Its output is in ${shell.file}.`);
	await shells.stop(shell, "you stopped it");
	return text(`Stopped "${shell.title}". Its output is in ${shell.file}.`);
}
