/**
 * §15. `apply_patch`, the tool GPT edits files with in Codex.
 *
 * The format, the way a chunk finds its place and the line endings follow
 * `codex-rs/apply-patch`. Two things differ on purpose: the whole patch is worked
 * out before a file is written, so a chunk that does not fit leaves every file as
 * it was, and a file can be renamed without changing it.
 */

import { type Stats } from "node:fs";
import { chmod, mkdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

import { generateDiffString, generateUnifiedPatch, renderDiff, withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";

import type { AnyTool } from "./files.js";

// ----------------------------------------------------------------- parsing

interface Chunk {
	/** The line after `@@`, which the chunk comes after. */
	context: string | null;
	before: string[];
	after: string[];
	/** Where a context line is in `before` and in `after`. */
	kept: Array<[number, number]>;
	endOfFile: boolean;
}

export type Hunk =
	| { type: "add"; path: string; contents: string }
	| { type: "delete"; path: string }
	| { type: "update"; path: string; moveTo: string | null; chunks: Chunk[] };

const BEGIN = "*** Begin Patch";
const END = "*** End Patch";
const MOVE = "*** Move to: ";
const HEADERS = { add: "*** Add File: ", delete: "*** Delete File: ", update: "*** Update File: " } as const;
const LINE_RULE = "Every line should start with ' ' (context line), '+' (added line), or '-' (removed line)";

const invalid = (message: string) => new Error(`Invalid patch: ${message}`);

/** The hunk a header line opens. */
function header(line: string): Hunk | null {
	if (line.startsWith(HEADERS.add)) return { type: "add", path: line.slice(HEADERS.add.length), contents: "" };
	if (line.startsWith(HEADERS.delete)) return { type: "delete", path: line.slice(HEADERS.delete.length) };
	if (line.startsWith(HEADERS.update)) return { type: "update", path: line.slice(HEADERS.update.length), moveTo: null, chunks: [] };
	return null;
}

export function parsePatch(input: string): Hunk[] {
	let lines = input.trim().split(/\r?\n/);
	// A model used to the shell form may wrap the patch in a heredoc.
	if (/^<<(EOF|'EOF'|"EOF")$/.test(lines[0]!) && lines.at(-1)!.endsWith("EOF") && lines.length >= 4) lines = lines.slice(1, -1);
	if (lines[0]!.trim() !== BEGIN) throw invalid(`The first line of the patch must be '${BEGIN}'`);
	if (lines.length < 2 || lines.at(-1)!.trim() !== END) throw invalid(`The last line of the patch must be '${END}'`);

	const hunks: Hunk[] = [];
	let openedAt = 0;
	const fail = (index: number, message: string) => new Error(`Invalid patch hunk on line ${index + 1}: ${message}`);
	const isEmpty = (chunk: Chunk | undefined) => chunk !== undefined && chunk.before.length === 0 && chunk.after.length === 0;
	const close = (index: number) => {
		const last = hunks.at(-1);
		if (last?.type !== "update") return;
		if (last.chunks.length === 0 && last.moveTo === null) throw fail(openedAt, `Update file hunk for path '${last.path}' is empty`);
		if (isEmpty(last.chunks.at(-1))) throw fail(index, "Update hunk does not contain any lines");
	};

	for (let index = 1; index < lines.length - 1; index++) {
		const line = lines[index]!;
		const current = hunks.at(-1);
		// Inside an update, a marker with a space in front is a context line.
		const opened = header(current?.type === "update" ? line.trimEnd() : line.trim());
		if (opened) {
			close(index);
			hunks.push(opened);
			openedAt = index;
			continue;
		}
		if (current?.type === "add" && line.startsWith("+")) {
			current.contents += `${line.slice(1)}\n`;
			continue;
		}
		if (current?.type !== "update") {
			throw fail(index, `'${line.trim()}' is not a valid hunk header. Valid hunk headers: '${HEADERS.add}{path}', '${HEADERS.delete}{path}', '${HEADERS.update}{path}'`);
		}

		const marker = line.trimEnd();
		const last = current.chunks.at(-1);
		if (!last && current.moveTo === null && marker.startsWith(MOVE)) {
			current.moveTo = marker.slice(MOVE.length);
			continue;
		}
		if (marker === "@@" || marker.startsWith("@@ ")) {
			if (isEmpty(last)) throw fail(index, `Unexpected line found in update hunk: '${line}'. ${LINE_RULE}`);
			current.chunks.push({ context: marker === "@@" ? null : marker.slice(3), before: [], after: [], kept: [], endOfFile: false });
			continue;
		}
		if (last?.endOfFile) {
			if (marker === "") continue;
			throw fail(index, `Expected update hunk to start with a @@ context marker, got: '${line}'`);
		}
		if (marker === "*** End of File") {
			if (isEmpty(last)) throw fail(index, "Update hunk does not contain any lines");
			if (last) last.endOfFile = true;
			continue;
		}
		const sign = line === "" ? " " : line[0]!;
		if (!" +-".includes(sign)) {
			throw fail(index, last && !isEmpty(last)
				? `Expected update hunk to start with a @@ context marker, got: '${line}'`
				: `Unexpected line found in update hunk: '${line}'. ${LINE_RULE}`);
		}
		const chunk = last ?? { context: null, before: [], after: [], kept: [], endOfFile: false };
		if (!last) current.chunks.push(chunk);
		const text = line.slice(1);
		if (sign === " ") chunk.kept.push([chunk.before.length, chunk.after.length]);
		if (sign !== "+") chunk.before.push(text);
		if (sign !== "-") chunk.after.push(text);
	}
	close(lines.length - 1);
	if (hunks.length === 0) throw invalid("it changes no file");
	return hunks;
}

/** The files a patch names, also while it is still streaming in. */
export function patchFiles(input: unknown): Array<{ type: Hunk["type"]; path: string; moveTo?: string }> {
	if (typeof input !== "string") return [];
	const files: Array<{ type: Hunk["type"]; path: string; moveTo?: string }> = [];
	for (const line of input.split(/\r?\n/).slice(0, -1)) {
		const opened = header(line.trimEnd());
		if (opened) files.push({ type: opened.type, path: opened.path });
		else if (line.startsWith(MOVE) && files.length > 0) files.at(-1)!.moveTo = line.slice(MOVE.length).trimEnd();
	}
	return files;
}

// ---------------------------------------------------------------- matching

const ascii = (line: string) =>
	line
		.trim()
		.replace(/[\u2010-\u2015\u2212]/g, "-")
		.replace(/[\u2018-\u201B]/g, "'")
		.replace(/[\u201C-\u201F]/g, '"')
		.replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g, " ");

/** From strict to lenient: the first comparison with a match anywhere wins. */
const COMPARISONS: Array<(line: string) => string> = [(line) => line, (line) => line.trimEnd(), (line) => line.trim(), ascii];

function seek(lines: readonly string[], wanted: readonly string[], from: number, endOfFile: boolean): number {
	const last = lines.length - wanted.length;
	const first = endOfFile ? Math.max(last, from) : from;
	for (const as of COMPARISONS) {
		const pattern = wanted.map(as);
		for (let at = first; at <= last; at++) {
			if (pattern.every((line, index) => as(lines[at + index]!) === line)) return at;
		}
	}
	return -1;
}

/** The text of a file after the chunks. Lines the patch does not change keep their bytes. */
export function applyChunks(text: string, chunks: readonly Chunk[], path: string): string {
	if (chunks.length === 0) return text;
	const source = [...text.matchAll(/([^\r\n]*)(\r\n|\r|\n|$)/g)].filter(([whole]) => whole !== "").map(([, line, ending]) => ({ line: line!, ending: ending! }));
	const lines = source.map(({ line }) => line);
	const ending = source[0]?.ending || "\n";

	const replacements: Array<{ at: number; remove: number; insert: string[] }> = [];
	let from = 0;
	for (const chunk of chunks) {
		if (chunk.context !== null) {
			const at = seek(lines, [chunk.context], from, false);
			if (at === -1) throw new Error(`Failed to find context '${chunk.context}' in ${path}`);
			from = at + 1;
		}
		let { before, after } = chunk;
		if (before.length === 0) {
			replacements.push({ at: lines.length, remove: 0, insert: after });
			continue;
		}
		let at = seek(lines, before, from, chunk.endOfFile);
		if (at === -1 && before.at(-1) === "") {
			// The empty line can stand for the newline at the end of the file.
			before = before.slice(0, -1);
			if (after.at(-1) === "") after = after.slice(0, -1);
			at = before.length === 0 ? from : seek(lines, before, from, chunk.endOfFile);
		}
		if (at === -1) throw new Error(`Failed to find expected lines in ${path}:\n${chunk.before.join("\n")}`);

		// A context line may have matched leniently, so the file's own line stays.
		let old = 0;
		let fresh = 0;
		const replaceUpTo = (untilOld: number, untilNew: number) => {
			if (untilOld > old || untilNew > fresh) replacements.push({ at: at + old, remove: untilOld - old, insert: after.slice(fresh, untilNew) });
		};
		for (const [keptOld, keptNew] of chunk.kept) {
			if (keptOld >= before.length || keptNew >= after.length) break;
			replaceUpTo(keptOld, keptNew);
			old = keptOld + 1;
			fresh = keptNew + 1;
		}
		replaceUpTo(before.length, after.length);
		from = at + before.length;
	}

	const out: typeof source = [];
	let next = 0;
	for (const { at, remove, insert } of replacements.sort((a, b) => a.at - b.at)) {
		out.push(...source.slice(next, at), ...insert.map((line) => ({ line, ending })));
		next = at + remove;
	}
	out.push(...source.slice(next));
	return out.map((entry) => entry.line + (entry.ending || ending)).join("");
}

// ------------------------------------------------------------------- files

const BOM = "\uFEFF";

function decode(bytes: Buffer, path: string): string {
	try {
		return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
	} catch {
		throw new Error(`Failed to read file to update ${path}: it is not UTF-8 text`);
	}
}

function update(bytes: Buffer, chunks: readonly Chunk[], path: string): Buffer {
	if (chunks.length === 0) return bytes;
	const text = decode(bytes, path);
	const mark = text.startsWith(BOM) ? BOM : "";
	return Buffer.from(mark + applyChunks(text.slice(mark.length), chunks, path));
}

const code = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;
const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Where a path leads through its links, whether or not the file is there yet. */
async function follow(path: string): Promise<string> {
	try {
		return await realpath(path);
	} catch (error) {
		if (code(error) !== "ENOENT" || dirname(path) === path) return path;
		return join(await follow(dirname(path)), basename(path));
	}
}

interface FileState {
	/** The path as the patch has it. */
	shown: string;
	before: Buffer | null;
	after: Buffer | null;
	/** Of the file, or of the file moved here. */
	mode?: number;
	/** The key of the file moved here. */
	movedFrom?: string;
}

export interface PatchedFile {
	path: string;
	status: "added" | "modified" | "deleted";
	movedFrom?: string;
	diff: string;
	patch: string;
}

/** Work out what every file becomes, without touching one. */
async function plan(hunks: readonly Hunk[], locate: (path: string) => string): Promise<{ files: Map<string, FileState>; summary: string[] }> {
	const files = new Map<string, FileState>();
	const summary: Record<"A" | "M" | "D", string[]> = { A: [], M: [], D: [] };

	const load = async (key: string, shown: string): Promise<FileState> => {
		const known = files.get(key);
		if (known) return known;
		let info: Stats | null = null;
		try {
			info = await stat(key);
		} catch (error) {
			if (code(error) !== "ENOENT") throw new Error(`Failed to read ${shown}: ${reason(error)}`);
		}
		if (info && !info.isFile()) throw new Error(`${shown} is not a file`);
		const before = info ? await readFile(key) : null;
		const state: FileState = { shown, before, after: before, ...(info ? { mode: info.mode } : {}) };
		files.set(key, state);
		return state;
	};
	const existing = async (key: string, shown: string, action: string): Promise<FileState & { after: Buffer }> => {
		const state = await load(key, shown);
		if (state.after === null) throw new Error(`Failed to ${action} ${shown}: no such file`);
		return state as FileState & { after: Buffer };
	};
	// Removing a link removes the link, not the file it leads to.
	const entryOf = async (path: string) => join(await follow(dirname(locate(path))), basename(locate(path)));

	for (const hunk of hunks) {
		if (hunk.type === "add") {
			(await load(await follow(locate(hunk.path)), hunk.path)).after = Buffer.from(hunk.contents);
			summary.A.push(hunk.path);
		} else if (hunk.type === "delete") {
			(await existing(await entryOf(hunk.path), hunk.path, "delete file")).after = null as never;
			summary.D.push(hunk.path);
		} else {
			const key = await follow(locate(hunk.path));
			const source = await existing(key, hunk.path, "read file to update");
			const contents = update(source.after, hunk.chunks, hunk.path);
			const target = hunk.moveTo === null ? key : await follow(locate(hunk.moveTo));
			if (hunk.moveTo === null || target === key) {
				source.after = contents;
			} else {
				const moved = await load(target, hunk.moveTo);
				const entry = await entryOf(hunk.path);
				moved.after = contents;
				moved.mode = source.mode;
				moved.movedFrom = entry;
				(await existing(entry, hunk.path, "move file")).after = null as never;
			}
			summary.M.push(hunk.moveTo ?? hunk.path);
		}
	}
	return { files, summary: (["A", "M", "D"] as const).flatMap((sign) => summary[sign].map((path) => `${sign} ${path}`)) };
}

/** Write what `plan` worked out: new contents first, so a failure loses nothing. */
async function commit(files: Map<string, FileState>): Promise<void> {
	const done: string[] = [];
	const changed = [...files].filter(([, { before, after, movedFrom }]) =>
		after === null ? before !== null : movedFrom !== undefined || !before?.equals(after),
	);
	for (const [key, { shown, after, mode, movedFrom }] of changed.sort(([, a], [, b]) => Number(a.after === null) - Number(b.after === null))) {
		try {
			if (after === null) {
				await rm(key);
			} else {
				await mkdir(dirname(key), { recursive: true });
				await writeFile(key, after);
				if (movedFrom && mode !== undefined) await chmod(key, mode & 0o777);
			}
		} catch (error) {
			throw new Error(
				`Failed to ${after === null ? "delete" : "write"} ${shown}: ${reason(error)}\n` +
					(done.length ? `These files were already changed: ${done.join(", ")}` : "No other file was changed."),
			);
		}
		done.push(shown);
	}
}

/** What changed in each file, for the person and for Pilot. */
function changes(files: Map<string, FileState>): PatchedFile[] {
	const moved = new Set([...files.values()].filter(({ after }) => after !== null).map(({ movedFrom }) => movedFrom));
	const out: PatchedFile[] = [];
	for (const [key, state] of files) {
		if (state.after === null && (state.before === null || moved.has(key))) continue;
		const origin = state.after !== null && state.movedFrom ? files.get(state.movedFrom) : undefined;
		const old = origin ? origin.before : state.before;
		if (!origin && old && state.after?.equals(old)) continue;
		// Bytes that are not text have no diff.
		const [from, to] = [old?.toString("utf8") ?? "", state.after?.toString("utf8") ?? ""];
		const text = !from.includes("\0") && !to.includes("\0");
		out.push({
			path: state.shown,
			status: state.after === null ? "deleted" : old === null ? "added" : "modified",
			...(origin ? { movedFrom: origin.shown } : {}),
			diff: text ? generateDiffString(from, to).diff : "",
			patch: text ? generateUnifiedPatch(state.shown, from, to) : "",
		});
	}
	return out;
}

let previous: Promise<unknown> = Promise.resolve();

/** Patches run in the order they were called: a later one in a turn may build on an earlier one. */
export function applyPatch(input: string, cwd: string, signal?: AbortSignal): Promise<{ text: string; files: PatchedFile[] }> {
	const run = previous.then(() => patchFilesOnDisk(input, cwd, signal));
	previous = run.catch(() => {});
	return run;
}

async function patchFilesOnDisk(input: string, cwd: string, signal?: AbortSignal): Promise<{ text: string; files: PatchedFile[] }> {
	const hunks = parsePatch(input);
	const locate = (path: string) => (path.startsWith("~/") ? join(homedir(), path.slice(2)) : resolve(cwd, path));
	const named = hunks.flatMap((hunk) => (hunk.type === "update" && hunk.moveTo !== null ? [hunk.path, hunk.moveTo] : [hunk.path]));
	const run = async () => {
		const { files, summary } = await plan(hunks, locate);
		if (signal?.aborted) throw new Error("Operation aborted");
		await commit(files);
		return { text: ["Success. Updated the following files:", ...summary].join("\n"), files: changes(files) };
	};
	// Pi's own tools change a file under its queue, so a patch holds the queue of each of its files.
	return holding([...new Set(await Promise.all(named.map((path) => follow(locate(path)))))], run);
}

/**
 * Run with the queue of every file held. All are asked for in one go: Pi hands
 * them out in the order asked, so another tool that wants two of them comes
 * wholly before or after. Asking for one while holding another can deadlock.
 */
async function holding<T>(paths: readonly string[], run: () => Promise<T>): Promise<T> {
	let release!: () => void;
	const released = new Promise<void>((resolve) => (release = resolve));
	const queues: Array<Promise<void>> = [];
	const held = paths.map(
		(path) => new Promise<void>((resolve, reject) => {
			const queue = withFileMutationQueue(path, () => (resolve(), released));
			queue.catch(reject);
			queues.push(queue);
		}),
	);
	try {
		await Promise.all(held);
		return await run();
	} finally {
		release();
		await Promise.allSettled(queues);
	}
}

// -------------------------------------------------------------------- tool

/** The grammar Codex gives with the tool. */
const GRAMMAR = `start: begin_patch hunk+ end_patch
begin_patch: "*** Begin Patch" LF
end_patch: "*** End Patch" LF?

hunk: add_hunk | delete_hunk | update_hunk
add_hunk: "*** Add File: " filename LF add_line+
delete_hunk: "*** Delete File: " filename LF
update_hunk: "*** Update File: " filename LF change_move? change?

filename: /(.+)/
add_line: "+" /(.*)/ LF -> line

change_move: "*** Move to: " filename LF
change: (change_context | change_line)+ eof_line?
change_context: ("@@" | "@@ " /(.+)/) LF
change_line: ("+" | "-" | " ") /(.*)/ LF
eof_line: "*** End of File" LF

%import common.LF
`;

const SIGNS = { add: "A", delete: "D", update: "M" } as const;

export function applyPatchTool(): AnyTool {
	return {
		name: "apply_patch",
		label: "apply_patch",
		description: "The `apply_patch` tool can be used to edit files. This is a FREEFORM tool, so do not wrap the patch in JSON.",
		promptSnippet: "Add, change, move and delete files with a patch",
		promptGuidelines: ["Use apply_patch to create and edit files, not a shell command or a script, unless a tool generates or formats them."],
		parameters: Type.Object({ input: Type.String({ description: "The entire contents of the apply_patch command" }) }, { additionalProperties: false }),
		constrainedSampling: { type: "grammar", variants: { openai_lark: GRAMMAR } },
		async execute(_id, params, signal, _onUpdate, ctx) {
			try {
				const { text, files } = await applyPatch(params.input, ctx.cwd, signal);
				return { content: [{ type: "text", text }], details: { files } };
			} catch (error) {
				throw new Error(`apply_patch failed: ${reason(error)}`);
			}
		},
		renderCall(args, theme, context) {
			const files = patchFiles(args?.input).map(({ type, path, moveTo }) => `\n${SIGNS[type]} ${path}${moveTo ? ` → ${moveTo}` : ""}`);
			const text = theme.fg("toolTitle", theme.bold("apply_patch")) + theme.fg("accent", files.join(""));
			const component = context.lastComponent instanceof Text ? context.lastComponent : new Text("", 0, 0);
			component.setText(text);
			return component;
		},
		renderResult(result, _options, theme, context) {
			const files = (result.details as { files?: PatchedFile[] } | undefined)?.files ?? [];
			const text = context.isError
				? theme.fg("error", result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n"))
				: files
						.filter(({ diff }) => diff)
						.map(({ path, diff }) => (files.length > 1 ? `${theme.fg("accent", path)}\n` : "") + renderDiff(diff, { filePath: path }))
						.join("\n\n");
			const component = context.lastComponent instanceof Text ? context.lastComponent : new Text("", 0, 0);
			component.setText(text ? `\n${text}` : "");
			return component;
		},
	};
}
