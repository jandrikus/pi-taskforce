/**
 * §15. What each model family calls the tools.
 *
 * A model is trained with the tool names of its own harness: Claude with Claude
 * Code, GPT with Codex, DeepSeek with DeepSeek Harness. The canonical name is the
 * one agent definitions, settings and this code use; the model reads its own.
 */

export type Family = "claude" | "gpt" | "deepseek";

export const FAMILIES: readonly Family[] = ["claude", "gpt", "deepseek"];

/**
 * A name stands for one canonical tool in every family, so a call can be traced
 * back without knowing which model made it. A tool a family is missing from
 * keeps its canonical name there.
 */
export const NAMES = {
	// Codex reads text through the shell, and has one tool for what `edit` and `write` do.
	read: { claude: "Read", gpt: "view_image", deepseek: "read" },
	edit: { claude: "Edit", gpt: "apply_patch", deepseek: "edit" },
	write: { claude: "Write", gpt: "apply_patch", deepseek: "write" },
	subagent: { claude: "Agent", gpt: "spawn_agent", deepseek: "subagent" },
	messageSubagent: { claude: "SendMessage", gpt: "followup_task", deepseek: "send_message" },
	listSubagents: { claude: "ListAgents", gpt: "list_agents", deepseek: "list_agents" },
	closeSubagent: { claude: "TaskStop", gpt: "interrupt_agent", deepseek: "interrupt_agent" },
	ask: { claude: "AskUserQuestion", gpt: "request_user_input", deepseek: "ask_user_question" },
	// No harness has these two, so they follow the family's style.
	answer_subagent: { claude: "AnswerSubagent", gpt: "answer_subagent", deepseek: "answer_subagent" },
	bash: { claude: "Bash", gpt: "exec_command", deepseek: "bash" },
	monitor: { claude: "Monitor", gpt: "monitor", deepseek: "monitor" },
	readShell: { gpt: "write_stdin", deepseek: "job_output" },
	// Claude Code stops a shell and an agent with the same tool, so the name stands
	// for `closeSubagent`, which takes both. This one has it where that is missing.
	stopShell: { claude: "TaskStop", deepseek: "job_kill" },
	consultAdvisor: { claude: "ConsultAdvisor", gpt: "consult_advisor", deepseek: "consult_advisor" },
} as const satisfies Record<string, Partial<Record<Family, string>>>;

export type CanonicalTool = keyof typeof NAMES;

/** §17. The tools that come with `bash`, and are never there without it. */
export const SHELL_TOOLS = ["monitor", "readShell", "stopShell"] as const satisfies readonly CanonicalTool[];

/** Whether a model gets one of them: some harnesses do without. */
export function hasShellTool(tool: (typeof SHELL_TOOLS)[number], family: Family | null): boolean {
	// GPT stops a shell with an interrupt through `write_stdin`; others read the output file.
	if (tool === "readShell") return family === "gpt" || family === "deepseek";
	return tool === "monitor" || family !== "gpt";
}

const CANONICAL = new Map<string, CanonicalTool>();
for (const [canonical, names] of Object.entries(NAMES) as Array<[CanonicalTool, Partial<Record<Family, string>>]>) {
	for (const name of [canonical, ...(Object.values(names) as string[])]) {
		if (!CANONICAL.has(name)) CANONICAL.set(name, canonical);
	}
}

/** The canonical name of a tool, whichever family's name it is given. Other tools keep theirs. */
export function canonicalName(name: string): string {
	return CANONICAL.get(name) ?? name;
}

/** The tools whose permission a call under this name needs. A patch both creates and changes files. */
export function canonicalNames(name: string): string[] {
	return name === NAMES.edit.gpt ? ["edit", "write"] : [canonicalName(name)];
}

/** What an agent must be allowed for Codex's version of a file tool to do the same job. */
export const CODEX_NEEDS: Partial<Record<CanonicalTool, readonly CanonicalTool[]>> = {
	read: ["read", "bash"],
	edit: ["edit", "write"],
	write: ["edit", "write"],
};

/** Every name the listed tools can have, so an allowlist admits the one the model gets. */
export function withEveryName(tools: readonly string[]): string[] {
	const out = new Set<string>();
	for (const tool of tools) {
		out.add(tool);
		if (!Object.hasOwn(NAMES, tool)) continue;
		for (const name of Object.values(NAMES[tool as CanonicalTool])) {
			if (name !== NAMES.edit.gpt || canonicalNames(name).every((needed) => tools.includes(needed))) out.add(name);
		}
	}
	return [...out];
}

export function nameFor(tool: CanonicalTool, family: Family | null): string {
	const names: Partial<Record<Family, string>> = NAMES[tool];
	return (family && names[family]) || tool;
}

/** The family of a model, from its id alone: the same model is served by many providers. */
export function familyOf(model: { id: string } | null | undefined): Family | null {
	const id = model?.id.toLowerCase() ?? "";
	if (/(^|[^a-z])claude/.test(id)) return "claude";
	if (/(^|[^a-z])deepseek/.test(id)) return "deepseek";
	if (/(^|[^a-z])(gpt|codex)(-|$)/.test(id)) return "gpt";
	return null;
}

const RUN_CONTROLS: Record<Family, Record<string, string>> = {
	claude: { "`worktree`: true": '`isolation`: "worktree"' },
	gpt: { "`fork`: true": '`fork_turns`: "all"' },
	deepseek: {},
};

/**
 * Our own prompt text with the tools named as this model knows them. Only for
 * text this extension wrote: a report or a user's words are never rewritten.
 */
export function renderNames(text: string, family: Family | null, nameOf: (tool: CanonicalTool) => string): string {
	let out = text
		.replace(/\b(listSubagents|messageSubagent|closeSubagent|answer_subagent|consultAdvisor|readShell|stopShell)\b/g, (name) =>
			nameOf(name as CanonicalTool),
		)
		.replace(/(?<=\b(?:Use|When|call|calling) )ask\b|(?<=`)ask(?=`)/g, () => nameOf("ask"))
		.replace(/(?<=`)(?:bash|monitor|read)(?=`)/g, (name) => nameOf(name as CanonicalTool))
		.replace(/(?<=\bthe )subagent(?= tool\b)/g, () => nameOf("subagent"));
	if (family) {
		for (const [from, to] of Object.entries(RUN_CONTROLS[family])) out = out.replaceAll(from, to);
	}
	return out;
}
