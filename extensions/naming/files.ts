/**
 * §15. Pi's own `read`, `edit` and `write` behind the parameters Claude Code and
 * DeepSeek Harness share. Pi does the work; only the shape of the call and of the
 * read result differs.
 */

import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

import {
	createEditToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	type SessionBeforeCompactEvent,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";

import { canonicalName } from "./names.js";
import { patchFiles } from "./patch.js";

type Definition = ToolDefinition<TSchema, any, any>;
type Loose<F> = F extends (first: any, ...rest: infer R) => infer Result ? (first: any, ...rest: R) => Result : never;

/** A definition whose arguments are not typed, because a tool list mixes parameter schemas. */
export type AnyTool = Omit<Definition, "execute" | "renderCall" | "renderResult" | "prepareArguments"> & {
	execute: (
		id: string,
		params: any,
		signal: Parameters<Definition["execute"]>[2],
		onUpdate: Parameters<Definition["execute"]>[3],
		ctx: Parameters<Definition["execute"]>[4],
	) => ReturnType<Definition["execute"]>;
	renderCall?: Loose<NonNullable<Definition["renderCall"]>>;
	renderResult?: Definition["renderResult"];
	prepareArguments?: (args: unknown) => any;
};
export type FileTool = "read" | "edit" | "write";

export interface FileToolOptions {
	cwd: string;
	/** Pi's `images.autoResize`, read when a file is read. */
	autoResizeImages: () => boolean | undefined;
}

/** Pi's own definition, for a model that has no other name for the tool. */
export function piFileTool(tool: FileTool, options: FileToolOptions): AnyTool {
	if (tool === "edit") return createEditToolDefinition(options.cwd) as AnyTool;
	if (tool === "write") return createWriteToolDefinition(options.cwd) as AnyTool;
	const base = createReadToolDefinition(options.cwd) as AnyTool;
	return {
		...base,
		execute: (...args) =>
			createReadToolDefinition(options.cwd, { autoResizeImages: options.autoResizeImages() }).execute(...args),
	};
}

type ReadResult = Awaited<ReturnType<AnyTool["execute"]>>;

const MORE_LINES = /\n\n\[\d+ more lines in file\. Use offset=\d+ to continue\.\]$/;

/** Number the file lines of a text read and leave Pi's notices and images alone. */
export function numberLines(
	result: ReadResult,
	args: { offset?: number; limit?: number },
	format: (number: number, line: string) => string,
): ReadResult {
	const only = result.content.length === 1 ? result.content[0] : undefined;
	if (only?.type !== "text" || only.text.length === 0) return result;
	// An image Pi could not show comes back as a single note rather than as file text.
	if (/^Read image file .+ \[image\/[a-z.+-]+\]\n/.test(only.text)) return result;

	const truncation = (result.details as { truncation?: { content: string; firstLineExceedsLimit?: boolean } } | undefined)
		?.truncation;
	if (truncation?.firstLineExceedsLimit) return result;
	let body = only.text;
	if (truncation) body = truncation.content;
	else if (args.limit !== undefined) body = only.text.replace(MORE_LINES, "");
	const notice = only.text.slice(body.length);

	const first = args.offset && args.offset > 0 ? args.offset : 1;
	const lines = body.split("\n");
	// The end of the last line is not another line.
	const tail = !notice && lines.length > 1 && lines.at(-1) === "" ? (lines.pop(), "\n") : "";
	const text = lines.map((line, index) => format(first + index, line)).join("\n") + tail + notice;
	return { ...result, content: [{ ...only, text }] };
}

/**
 * The edits that replace every match. Pi's `edit` wants each match to be unique,
 * so more than one match becomes a single edit of the whole text: Pi still
 * matches it against the file under its own lock, and refuses if it changed.
 */
export async function replaceAllEdits(
	cwd: string,
	path: string,
	oldText: string,
	newText: string,
): Promise<{ edits: Array<{ oldText: string; newText: string }>; matches: number }> {
	const plain = { edits: [{ oldText, newText }], matches: 1 };
	const lf = (text: string) => text.replace(/\r\n?/g, "\n");
	const wanted = lf(oldText);
	if (!wanted) return plain;
	let raw: string;
	try {
		raw = await readFile(path.startsWith("~/") ? join(homedir(), path.slice(2)) : resolve(cwd, path), "utf8");
	} catch {
		// Pi resolves more spellings of a path than this, and words the error.
		return plain;
	}
	const content = lf(raw.replace(/^\uFEFF/, ""));
	const parts = content.split(wanted);
	if (parts.length <= 2) return plain;
	// Pi gives a replaced range the line ending it starts with, so a whole-file
	// edit of a mixed file would rewrite lines nobody asked to change.
	const withoutCrLf = raw.replaceAll("\r\n", "");
	if (withoutCrLf.includes("\r") || (raw.includes("\r\n") && withoutCrLf.includes("\n"))) {
		throw new Error(
			`${path} mixes line endings, so replace_all is not available for it. Edit each of the ${parts.length - 1} matches on its own.`,
		);
	}
	return { edits: [{ oldText: content, newText: parts.join(lf(newText)) }], matches: parts.length - 1 };
}

/**
 * Pi lists the files a compacted stretch read and changed, but knows only calls
 * with a `path` under its own names. This adds the others.
 */
export function addFileOps(preparation: SessionBeforeCompactEvent["preparation"]): void {
	const { fileOps } = preparation;
	const sets: Record<string, Set<string>> = { read: fileOps.read, edit: fileOps.edited, write: fileOps.written };
	for (const message of [...preparation.messagesToSummarize, ...preparation.turnPrefixMessages]) {
		if (message.role !== "assistant") continue;
		for (const block of message.content) {
			if (block.type !== "toolCall") continue;
			const args = block.arguments as { file_path?: unknown; path?: unknown; input?: unknown } | undefined;
			if (block.name === "apply_patch") {
				for (const { type, path, moveTo } of patchFiles(args?.input)) (type === "add" ? fileOps.written : fileOps.edited).add(moveTo ?? path);
				continue;
			}
			const path = block.name === "view_image" ? args?.path : args?.file_path;
			if (typeof path === "string") sets[canonicalName(block.name)]?.add(path);
		}
	}
}
