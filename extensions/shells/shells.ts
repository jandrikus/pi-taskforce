/**
 * §17. The shell commands of this agent, and which of them run in the background.
 *
 * Every command is started here, so one that turns out to be slow can move to
 * the background as it is. A background shell belongs to this process: it ends
 * with the session, and its end is a notice to the model.
 */

import { randomInt } from "node:crypto";
import { closeSync, fstatSync, mkdtempSync, openSync, readSync, unlinkSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { BashOperations } from "@earendil-works/pi-coding-agent";

import { LineEvents } from "./lines.js";

/** A background shell that has written this much is stopped before it fills the disk. */
const OUTPUT_BYTES = 1024 * 1024 * 1024;
const TAIL_BYTES = 2000;
const LOG_ENV = "PI_TASKFORCE_SHELL_LOG";

export type ShellStatus = "running" | "completed" | "failed" | "stopped";

export interface Shell {
	readonly id: string;
	readonly kind: "command" | "monitor";
	readonly title: string;
	readonly file: string;
	readonly startedAt: number;
	background: boolean;
	status: ShellStatus;
	exitCode: number | null;
	/** Why it did not end by itself. */
	reason: string | null;
	/** Resolves once the command has ended and its output is on disk. */
	readonly ended: Promise<void>;
}

interface Entry extends Shell {
	abort: AbortController;
	fd: number;
	bytes: number;
	readTo: number;
	/** The model has seen the end already, so no notice is due. */
	collected: boolean;
	/** Its notice is out, or none was due. */
	told: boolean;
	limit: ReturnType<typeof setTimeout> | null;
}

export interface StartOptions {
	operations: BashOperations;
	command: string;
	cwd: string;
	title: string;
	env: NodeJS.ProcessEnv | undefined;
	kind?: Shell["kind"];
	onData?: (data: Buffer) => void;
}

export interface ShellHooks {
	/** Something the model has to be told, waking it when it is idle. */
	notify: (shell: Shell, text: string) => void;
	/** A shell moved to the background, or a background shell ended. */
	changed: (shell: Shell) => void;
}

export class Shells {
	private readonly shells = new Map<string, Entry>();
	private dir: string | null = null;
	private closed = false;

	constructor(private readonly hooks: ShellHooks) {}

	get running(): Shell[] {
		return [...this.shells.values()].filter((shell) => shell.background && shell.status === "running");
	}

	/** A background shell still runs, or its end has yet to be told. */
	get unsettled(): boolean {
		return !this.closed && [...this.shells.values()].some((shell) => shell.background && !shell.told);
	}

	/** A background shell, running or ended. */
	find(id: string): Shell | null {
		const shell = this.shells.get(id.trim());
		return shell?.background ? shell : null;
	}

	start(options: StartOptions): Shell {
		this.dir ??= mkdtempSync(join(tmpdir(), "pi-shells-"));
		let id: string;
		do id = String(randomInt(10_000, 1_000_000));
		while (this.shells.has(id));
		const file = join(this.dir, `${id}.output`);
		const monitor = options.kind === "monitor";
		const entry = {
			id, file, kind: options.kind ?? "command", title: options.title, startedAt: Date.now(),
			background: false, status: "running", exitCode: null, reason: null,
			abort: new AbortController(), fd: openSync(file, "a+", 0o600), bytes: 0, readTo: 0, collected: false, told: false, limit: null,
		} as unknown as Entry;
		this.shells.set(id, entry);

		const events = monitor
			? new LineEvents({
					event: (text) => this.hooks.notify(entry, eventText(entry, text)),
					flood: (count) =>
						this.end(entry, `it printed too much (${count} events left out). Start it again with a command that filters its output`),
				})
			: null;
		const onData = (data: Buffer) => {
			// Pi can hand over a last piece after the command has ended.
			if (entry.fd < 0) return;
			writeSync(entry.fd, data);
			entry.bytes += data.length;
			if (entry.background && entry.bytes > OUTPUT_BYTES) this.end(entry, "its output passed 1 GB");
			events?.push(data);
			options.onData?.(data);
		};
		// Pi joins stdout and stderr. A monitor's events are its stdout only, so its
		// stderr goes to the output file by itself.
		const command = monitor ? `exec 2>>"$${LOG_ENV}"\n${options.command}` : options.command;
		const env = monitor ? { ...(options.env ?? process.env), [LOG_ENV]: file } : options.env;
		const done = options.operations.exec(command, options.cwd, { onData, signal: entry.abort.signal, ...(env ? { env } : {}) });
		(entry as { ended: Promise<void> }).ended = done.then(
			({ exitCode }) => {
				entry.exitCode = exitCode;
				entry.status = entry.reason ? "stopped" : exitCode === 0 ? "completed" : "failed";
			},
			(error: unknown) => {
				entry.status = entry.reason ? "stopped" : "failed";
				entry.reason ??= error instanceof Error ? error.message : String(error);
			},
		).then(() => {
			if (entry.limit) clearTimeout(entry.limit);
			if (!this.closed) events?.end();
			closeSync(entry.fd);
			entry.fd = -1;
			if (!entry.background) {
				this.shells.delete(id);
				unlinkSync(file);
				return;
			}
			// The end is not recorded when the session takes the shell with it, so a
			// resumed session can tell the model.
			if (this.closed) return;
			this.hooks.changed(entry);
			// Whoever waits for this end reads it first, and then no notice is due.
			setImmediate(() => {
				if (!entry.collected && !this.closed) this.hooks.notify(entry, endText(entry, events?.sent ?? null, this.tail(entry)));
				entry.told = true;
			});
		});
		return entry;
	}

	/** From here on the shell outlives the call that started it. `limitMs` stops it when it takes longer. */
	toBackground(shell: Shell, limitMs: number | null): void {
		const entry = shell as Entry;
		if (entry.background || entry.status !== "running") return;
		entry.background = true;
		entry.readTo = entry.bytes;
		if (limitMs !== null) {
			entry.limit = setTimeout(() => this.end(entry, `it reached its limit of ${duration(limitMs)}`), limitMs);
		}
		this.hooks.changed(entry);
	}

	/** Stop a shell. The one who stops it knows, so by default the model gets no notice. */
	async stop(shell: Shell, reason: string, options: { notify?: boolean } = {}): Promise<void> {
		const entry = shell as Entry;
		if (entry.status !== "running") return;
		entry.collected = !options.notify;
		this.end(entry, reason);
		await entry.ended;
	}

	/** The output since the last read, as bytes of text, and whether some was left out. */
	read(shell: Shell, maxBytes: number): { text: string; skipped: number } {
		const entry = shell as Entry;
		if (entry.status !== "running") entry.collected = true;
		const fd = openSync(entry.file, "r");
		try {
			const size = fstatSync(fd).size;
			const from = Math.max(entry.readTo, size - maxBytes);
			const skipped = from - entry.readTo;
			entry.readTo = size;
			return { text: readRange(fd, from, size), skipped };
		} finally {
			closeSync(fd);
		}
	}

	/** The session is over: every command ends with it. */
	async close(): Promise<void> {
		this.closed = true;
		const running = [...this.shells.values()].filter((shell) => shell.status === "running");
		for (const shell of running) this.end(shell, "the session ended");
		await Promise.race([Promise.all(running.map((shell) => shell.ended)), new Promise((done) => setTimeout(done, 2000))]);
	}

	private end(entry: Entry, reason: string): void {
		if (entry.status !== "running" || entry.reason) return;
		entry.reason = reason;
		entry.abort.abort();
	}

	private tail(entry: Entry): string {
		try {
			const fd = openSync(entry.file, "r");
			try {
				const size = fstatSync(fd).size;
				const from = Math.max(0, size - TAIL_BYTES);
				return (from > 0 ? "..." : "") + readRange(fd, from, size).trimEnd();
			} finally {
				closeSync(fd);
			}
		} catch {
			return "";
		}
	}
}

/** Bytes `from` to `to` as text, starting at a whole character. */
function readRange(fd: number, from: number, to: number): string {
	const buffer = Buffer.alloc(to - from);
	const length = readSync(fd, buffer, 0, buffer.length, from);
	let start = 0;
	if (from > 0) while (start < length && start < 3 && (buffer[start]! & 0xc0) === 0x80) start++;
	return buffer.subarray(start, length).toString("utf8");
}

export function duration(ms: number): string {
	const seconds = Math.round(ms / 1000);
	if (seconds < 120) return `${ms < 1000 ? ms / 1000 : seconds}s`;
	const minutes = Math.round(seconds / 60);
	return minutes < 120 ? `${minutes} min` : `${Math.round(minutes / 6) / 10} h`;
}

/** How a shell ended, in a few words. */
export function outcome(shell: Shell): string {
	if (shell.status === "running") return `running for ${duration(Date.now() - shell.startedAt)}`;
	if (shell.status === "stopped") return `stopped: ${shell.reason}`;
	if (shell.exitCode === null) return `failed: ${shell.reason}`;
	return `${shell.status} with exit code ${shell.exitCode}`;
}

// Command output is not ours, so it cannot close the block it is put in.
const inert = (text: string) => text.replace(/<(?=\/?(?:task-notification|event|output)\b)/g, "&lt;");

function block(shell: Shell, lines: string[]): string {
	return ["<task-notification>", `<task-id>${shell.id}</task-id>`, ...lines, "</task-notification>"].join("\n");
}

function eventText(shell: Shell, text: string): string {
	return block(shell, [`<summary>Monitor event: "${inert(shell.title)}"</summary>`, `<event>${inert(text)}</event>`]);
}

function endText(shell: Shell, events: number | null, tail: string): string {
	const what = shell.kind === "monitor" ? "Monitor" : "Background command";
	const sent = events === null ? "" : ` after ${events} event${events === 1 ? "" : "s"}`;
	return block(shell, [
		`<output-file>${shell.file}</output-file>`,
		`<status>${shell.status}</status>`,
		`<summary>${what} "${inert(shell.title)}" ${inert(outcome(shell))}${sent}</summary>`,
		// A monitor's output has been sent as events.
		...(tail && events === null ? [`<output>\n${inert(tail)}\n</output>`] : []),
	]);
}
