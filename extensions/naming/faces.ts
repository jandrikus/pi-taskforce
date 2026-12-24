/**
 * §15. Each family's parameters for a tool, and how they map to the shared ones.
 *
 * `toArgs` also runs on a call that is still streaming in, for the renderers, so
 * it takes missing fields as they come.
 */

import { StringEnum } from "@earendil-works/pi-ai";
import { Type, type TSchema } from "typebox";

import { BACKGROUND_DESCRIPTION, BASH_DESCRIPTION, TIMEOUT_DESCRIPTION } from "../tools/shells.js";
import { type AnyTool, numberLines, replaceAllEdits } from "./files.js";
import type { CanonicalTool, Family } from "./names.js";
import { applyPatchTool } from "./patch.js";

/** Arguments of any of the tools below. */
type Args = any;

export interface Face {
	/** A tool of its own, where a family does the job in another way. Nothing else applies then. */
	tool?: () => AnyTool;
	/** Left out: the tool keeps its parameters and only the name differs. */
	parameters?: TSchema;
	toArgs?: (params: Args) => Args;
	/** What the renderers read, when that is not the arguments the tool runs with. */
	toRenderArgs?: (params: Args) => Args;
	description?: string;
	guidelines?: string[];
	/** The tool's line in the prompt's tool list. */
	snippet?: string;
	/** Runs instead of the plain translated call. */
	execute?: (tool: AnyTool, ...call: Parameters<AnyTool["execute"]>) => ReturnType<AnyTool["execute"]>;
}

const text = (description: string) => Type.String({ description });
const strict = { additionalProperties: false };

// ------------------------------------------------------------------- files

const readParameters = Type.Object({
	file_path: text("The path of the file to read"),
	offset: Type.Optional(Type.Integer({ minimum: 0, description: "The line number to start reading from. Only provide it if the file is too large to read at once" })),
	limit: Type.Optional(Type.Integer({ minimum: 1, description: "The number of lines to read. Only provide it if the file is too large to read at once" })),
}, strict);

function readFace(name: string, format: (number: number, line: string) => string, shape: string): Face {
	return {
		parameters: readParameters,
		description:
			"Read a file. Text comes back with line numbers, in the form " + shape + ", which are not part of the file. " +
			"Images (jpg, png, gif, webp, bmp) are shown to you. A long file is cut at 2000 lines or 50KB; continue with offset.",
		guidelines: [`Use ${name} to examine files instead of cat or sed.`],
		toArgs: (params) => ({ path: params?.file_path, offset: params?.offset, limit: params?.limit }),
		async execute(tool, id, params, signal, onUpdate, ctx) {
			const args = this.toArgs!(params);
			return numberLines(await tool.execute(id, args, signal, onUpdate, ctx), args, format);
		},
	};
}

function editFace(name: string): Face {
	return {
		parameters: Type.Object({
			file_path: text("The path of the file to modify"),
			old_string: text("The text to replace"),
			new_string: text("The text to replace it with (must be different from old_string)"),
			replace_all: Type.Optional(Type.Boolean({ default: false, description: "Replace all occurrences of old_string (default false)" })),
		}, strict),
		description:
			"Replace exact text in a file. old_string must match the file, including its indentation, and must not include " +
			"the line numbers a read shows. It must be unique in the file: add surrounding lines until it is, or set " +
			"replace_all to change every occurrence.",
		snippet: "Replace exact text in a file",
		guidelines: [`Use ${name} for targeted changes to an existing file.`],
		toArgs: (params) => ({
			path: params?.file_path,
			edits: [{ oldText: params?.old_string, newText: params?.new_string }],
		}),
		// Pi previews an edit as a single match, which a replace_all is not.
		toRenderArgs(params) {
			return params?.replace_all ? { path: params.file_path } : this.toArgs!(params);
		},
		async execute(tool, id, params, signal, onUpdate, ctx) {
			const args = this.toArgs!(params);
			if (!params.replace_all) return tool.execute(id, args, signal, onUpdate, ctx);
			const { edits, matches } = await replaceAllEdits(ctx.cwd, params.file_path, params.old_string, params.new_string);
			const result = await tool.execute(id, { ...args, edits }, signal, onUpdate, ctx);
			// Pi counts its own edits, which would read as one match out of many.
			const done = `Replaced ${matches} occurrence${matches === 1 ? "" : "s"} in ${params.file_path}.`;
			return { ...result, content: [{ type: "text" as const, text: done }] };
		},
	};
}

function writeFace(name: string): Face {
	return {
		parameters: Type.Object({
			file_path: text("The path of the file to write"),
			content: text("The content to write to the file"),
		}, strict),
		guidelines: [`Use ${name} only for new files or complete rewrites.`],
		toArgs: (params) => ({ path: params?.file_path, content: params?.content }),
	};
}

/** An image Pi has shown or, with a note why not, left out. */
const isImage = (part: { type: string; text?: string }) => part.type === "image" || /^Read image file .+ \[image\/[a-z.+-]+\]/.test(part.text ?? "");

const viewImage: Face = {
	parameters: Type.Object({ path: text("Local filesystem path to an image file.") }, strict),
	description:
		"View a local image file from the filesystem when visual inspection is needed. Use this for images already available on disk.",
	snippet: "View a local image file",
	guidelines: [],
	async execute(tool, id, params, signal, onUpdate, ctx) {
		const result = await tool.execute(id, { path: params.path }, signal, onUpdate, ctx);
		if (!result.content.some(isImage)) throw new Error(`${params.path} is not an image. Read text files with the shell.`);
		return result;
	},
};

const patch: Face = { tool: applyPatchTool };

const tabbed = (number: number, line: string) => `${number}\t${line}`;
const coloned = (number: number, line: string) => `${number}: ${line}`;

// --------------------------------------------------------------- subagents

const advisor = Type.Optional(Type.String({ minLength: 1, description: "Grant this non-forked worker consultation with your direct design-advisor child, by uuid" }));
const fork = Type.Optional(Type.Boolean({ description: "Override the type's default. true copies your conversation into the child" }));
const WORKTREE = "own git worktree and branch, from your last commit by default: your uncommitted changes are not in it. Removed again if the child changed nothing. Use it for each of two or more children that edit the same repository";
const worktree = Type.Optional(Type.Boolean({ description: `true runs the child in its ${WORKTREE}` }));
const worktreeName = Type.Optional(Type.String({ minLength: 1, description: "Name for the worktree, used for its directory and branch instead of a generated one. Implies a worktree. Refused when the directory or branch exists already" }));
const GOAL = "The child's goal: complete context, constraints and how to verify the result";
const prompt = Type.String({ minLength: 1, description: GOAL });
const summary = text("A short (3-5 word) description of the task");
const agentType = Type.Optional(Type.String({ default: "general", description: "Agent type. Default general" }));

/** Only the fields that were given: a default belongs to the tool, not to its face. */
function given(fields: Record<string, unknown>): Record<string, unknown> {
	return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
}

const agent: Record<Family, Face> = {
	claude: {
		parameters: Type.Object({
			description: summary,
			prompt,
			subagent_type: agentType,
			isolation: Type.Optional(StringEnum(["worktree"] as const, { description: `"worktree" runs the child in its ${WORKTREE}` })),
			worktree_name: worktreeName,
			fork,
			advisor,
		}, strict),
		toArgs: (params) => given({
			type: params?.subagent_type,
			goal: params?.prompt,
			worktree: params?.isolation === "worktree" ? true : undefined,
			worktreeName: params?.worktree_name,
			fork: params?.fork,
			advisor: params?.advisor,
		}),
	},
	gpt: {
		parameters: Type.Object({
			task_name: text("Task name for the new agent. Use lowercase letters, digits, and underscores"),
			message: prompt,
			agent_type: agentType,
			fork_turns: Type.Optional(StringEnum(["none", "all"] as const, { description: "Parent history to inherit. Omit for the type's default, which is `none` unless its description says otherwise" })),
			worktree,
			worktree_name: worktreeName,
			advisor,
		}, strict),
		toArgs: (params) => given({
			type: params?.agent_type,
			goal: params?.message,
			fork: params?.fork_turns === undefined ? undefined : params.fork_turns === "all",
			worktree: params?.worktree,
			worktreeName: params?.worktree_name,
			advisor: params?.advisor,
		}),
	},
	deepseek: {
		parameters: Type.Object({ description: summary, prompt, agent_preset: agentType, fork, worktree, worktree_name: worktreeName, advisor }, strict),
		toArgs: (params) => given({
			type: params?.agent_preset,
			goal: params?.prompt,
			fork: params?.fork,
			worktree: params?.worktree,
			worktreeName: params?.worktree_name,
			advisor: params?.advisor,
		}),
	},
};

/** A tool that addresses one child, by the field this family uses for it. */
function addressed(field: string, rest: Record<string, TSchema> = {}): Face {
	return {
		parameters: Type.Object({ [field]: text("The child's uuid"), ...rest }, strict),
		toArgs: (params) => given({ subagent: params?.[field], message: params?.message }),
	};
}
const message = text("What to tell it");

// --------------------------------------------------------------------- ask

function askFace(options: { id: boolean; multi: string | null }): Face {
	const question: Record<string, TSchema> = {
		...(options.id ? { id: text("Stable identifier for mapping answers (snake_case)") } : {}),
		header: text("Short label shown in the UI (12 or fewer characters)"),
		question: text("The complete question to ask the user"),
		options: Type.Optional(Type.Array(
			Type.Object({
				label: text("The text the user sees and picks (1-5 words)"),
				description: Type.Optional(text("One short sentence on what picking it means")),
			}, strict),
			{ description: "The choices. Leave it out for a free-text answer. The user can always type another answer, so do not add an \"Other\" option" },
		)),
		...(options.multi ? { [options.multi]: Type.Optional(Type.Boolean({ description: "Whether the user may select more than one option. Defaults to false" })) } : {}),
	};
	return {
		parameters: Type.Object({
			questions: Type.Array(Type.Object(question, strict), { description: "Everything you need to know, in one call" }),
		}, strict),
		toArgs(params) {
			if (!Array.isArray(params?.questions)) return {};
			const used = new Set<string>();
			return {
				questions: params.questions.map((raw: Args, index: number) => {
					const header = typeof raw?.header === "string" ? raw.header.trim() : "";
					// Without an id the answer is read back by the question's label. A given
					// id is passed on as it is, so a repeated one is refused, not renamed.
					let id = raw?.id;
					if (!options.id) id = header && !used.has(header) ? header : `Q${index + 1}`;
					used.add(id);
					const choices = Array.isArray(raw?.options) && raw.options.length > 0 ? raw.options : undefined;
					return given({
						id,
						prompt: raw?.question,
						label: header || undefined,
						type: choices && options.multi && raw[options.multi] ? "multiselect" : undefined,
						options: choices?.map((choice: Args) => given({ value: choice?.label, label: choice?.label, description: choice?.description })),
					});
				}),
			};
		},
	};
}

// ------------------------------------------------------------------ shells

const milliseconds = (value: unknown) => (typeof value === "number" ? value / 1000 : undefined);
const optional = (schema: TSchema) => Type.Optional(schema);
const commandSummary = optional(text("What the command does, in 5-10 plain words"));
const runInBackground = optional(Type.Boolean({ description: BACKGROUND_DESCRIPTION }));
const workdir = optional(text("Working directory for this command. Defaults to the session's folder"));

const SESSION_RULE = "You can inspect PI_* environment variables for current model and session details.";
const BACKGROUND_RULE =
	"Run a long command with run_in_background and go on with other work, or end your turn. You get a message when it ends: never poll or sleep for it.";

const bash: Record<Family, Face> = {
	claude: {
		parameters: Type.Object({
			command: text("The command to execute"),
			timeout: optional(Type.Number({ description: `Milliseconds ${TIMEOUT_DESCRIPTION}` })),
			description: commandSummary,
			run_in_background: runInBackground,
		}, strict),
		guidelines: ["Use Bash for file operations like ls, rg, find", SESSION_RULE, BACKGROUND_RULE],
		toArgs: (params) => given({ ...params, timeout: milliseconds(params?.timeout) }),
	},
	gpt: {
		parameters: Type.Object({
			cmd: text("Shell command to execute."),
			workdir,
			yield_time_ms: optional(Type.Number({ description: "Wait before yielding output. Defaults to 10000 ms; effective range is 250-30000 ms." })),
		}, strict),
		description:
			"Runs a command, returning output or a session ID when it is still running. Output is stdout and stderr together, cut to its " +
			"last 2000 lines or 50KB; a longer one is saved to a file. A running session goes on in the background, and you get a message " +
			"when it ends: go on with other work or end your turn, and poll it only when you need its output now.",
		guidelines: [
			"Use exec_command for file operations like ls, rg, find",
			SESSION_RULE,
			"A message tells you when a running exec_command session ends. Do not poll in a loop or start the command again.",
		],
		toArgs: (params) => given({
			command: params?.cmd,
			workdir: params?.workdir,
			timeout: Math.min(30, Math.max(0.25, milliseconds(params?.yield_time_ms) ?? 10)),
			polls: true,
		}),
		toRenderArgs: (params) => ({ command: params?.cmd }),
	},
	deepseek: {
		parameters: Type.Object({
			description: commandSummary,
			command: text("The bash command to execute."),
			timeoutMs: optional(Type.Number({ description: `Milliseconds ${TIMEOUT_DESCRIPTION}` })),
			workdir,
			run_in_background: runInBackground,
		}, strict),
		toArgs(params) {
			const { timeoutMs, ...rest } = params ?? {};
			return given({ ...rest, timeout: milliseconds(timeoutMs), polls: true });
		},
	},
};

const monitor: Face = {
	parameters: Type.Object({
		description: text("What you are watching, in a few words. It is shown in every message"),
		command: text("Shell command or script. Each stdout line is an event; exit ends the watch"),
		timeout_ms: optional(Type.Number({ description: "The watch ends after this many milliseconds. Default 300000, at most 3600000" })),
	}, strict),
	toArgs: (params) => given({ description: params?.description, command: params?.command, timeout: milliseconds(params?.timeout_ms) }),
};

const readShell: Partial<Record<Family, Face>> = {
	gpt: {
		parameters: Type.Object({
			session_id: Type.Number({ description: "Identifier of the running exec_command or monitor session." }),
			chars: optional(text("Empty, which reads the output, or \\u0003, which stops the command. Its stdin is closed, so nothing else can be written.")),
			yield_time_ms: optional(Type.Number({ description: "How long to wait for the command to end. Effective range is 5000-300000 ms, by default 5000." })),
		}, strict),
		description: "Returns the recent output of a running exec_command session, or stops it.",
		toArgs: (params) => given({
			shell: params?.session_id === undefined ? undefined : String(params.session_id),
			interrupt: typeof params?.chars === "string" && params.chars.includes("\u0003") ? true : undefined,
			wait: Math.min(300, Math.max(5, milliseconds(params?.yield_time_ms) ?? 5)),
		}),
		async execute(tool, id, params, ...rest) {
			if (params.chars && !params.chars.includes("\u0003")) {
				const refusal = "Nothing was written: the command's stdin is closed. Stop it with chars \\u0003 and run it again with its input in the command, for example through a pipe or a flag.";
				return { content: [{ type: "text" as const, text: refusal }], details: undefined, isError: true } as Awaited<ReturnType<AnyTool["execute"]>>;
			}
			return tool.execute(id, this.toArgs!(params), ...rest);
		},
	},
	deepseek: {
		parameters: Type.Object({
			job_id: text("Job id returned by the tool that started the background work."),
			wait: optional(Type.Boolean({ description: "Block until the job finishes or the timeout expires; a timed-out wait leaves the job running. Defaults to false." })),
			timeout_ms: optional(Type.Number({ description: "Max wait in milliseconds with wait: true. Default 120000, at most 600000." })),
		}, strict),
		toArgs: (params) => given({
			shell: params?.job_id,
			wait: params?.wait ? milliseconds(params.timeout_ms) ?? 120 : undefined,
		}),
	},
};

function stopFace(field: string): Face {
	return {
		parameters: Type.Object({ [field]: text("The ID of the background command or monitor") }, strict),
		toArgs: (params) => given({ shell: params?.[field] }),
	};
}

// ------------------------------------------------------------------- table

const same: Face = {};

export const FACES: { [T in CanonicalTool]: Partial<Record<Family, Face>> } = {
	read: { claude: readFace("Read", tabbed, "`number<tab>line`"), gpt: viewImage, deepseek: readFace("read", coloned, "`number: line`") },
	edit: { claude: editFace("Edit"), gpt: patch, deepseek: editFace("edit") },
	write: { claude: writeFace("Write"), gpt: patch, deepseek: writeFace("write") },
	subagent: agent,
	messageSubagent: {
		claude: addressed("to", { summary: Type.Optional(text("A 5-10 word label for the call; the child does not read it")), message }),
		gpt: addressed("target", { message }),
		deepseek: addressed("agent", { message }),
	},
	listSubagents: { claude: same, gpt: same, deepseek: same },
	closeSubagent: {
		claude: {
			...addressed("task_id"),
			parameters: Type.Object({ task_id: text("The ID of the background command or monitor, or the subagent's uuid") }, strict),
			description:
				"Stop a background command, a monitor or one of your subagents, with everything it started.\n\n" +
				"A stopped subagent becomes idle and can still be woken later by messaging it.",
			snippet: "Stop a background command, a monitor or a subagent",
		},
	 gpt: addressed("target"), deepseek: addressed("agent") },
	ask: {
		claude: askFace({ id: false, multi: "multiSelect" }),
		gpt: askFace({ id: true, multi: null }),
		deepseek: askFace({ id: true, multi: "multi_select" }),
	},
	answer_subagent: { claude: same, gpt: same, deepseek: same },
	bash,
	monitor: { claude: monitor, gpt: same, deepseek: same },
	readShell,
	stopShell: { claude: stopFace("task_id"), deepseek: stopFace("job_id") },
	consultAdvisor: { claude: same, gpt: same, deepseek: same },
};
