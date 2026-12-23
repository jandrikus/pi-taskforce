/**
 * §15. One implementation per tool, shown to each model under its own name.
 *
 * Every name is registered at load but inactive, because pi restores a resumed
 * session's tools by name before the model is known. `apply` then turns the
 * active set into the current model's names. It only ever renames an active
 * tool, so no name gives access to a tool the session does not have.
 */

import { type ExtensionAPI, formatSkillsForPrompt, type Skill } from "@earendil-works/pi-coding-agent";

import { FACES } from "./faces.js";
import { type AnyTool, type FileTool, piFileTool } from "./files.js";
import { canonicalNames, type CanonicalTool, CODEX_NEEDS, FAMILIES, type Family, familyOf, hasShellTool, NAMES, nameFor, renderNames, SHELL_TOOLS } from "./names.js";

/** What a tool module needs from pi, so its tools can be registered under other names too. */
export type ToolRegistrar = Pick<ExtensionAPI, "registerTool">;

const FILE_TOOLS: readonly FileTool[] = ["read", "edit", "write"];

/** What decides on a model's tools. */
export interface NamedModel {
	id: string;
	/** Pi's record of what the provider's API takes. */
	compat?: object;
}

export class Naming {
	private readonly tools = new Map<CanonicalTool, AnyTool>();
	/** What this extension last registered under each name. */
	private readonly registered = new Map<string, AnyTool>();
	private readonly faces = new Map<string, AnyTool>();
	private readonly current = new Map<CanonicalTool, string>();
	private family: Family | null = null;

	constructor(
		private readonly pi: ExtensionAPI,
		/** `allowed` is what a forked child may call: its active tools are its parent's. */
		private readonly options: { enabled: boolean; cwd: string; allowed?: ReadonlySet<string> | null },
	) {
		if (!options.enabled) return;
		const file = { cwd: options.cwd, autoResizeImages: () => pi.getSettings().images?.autoResize };
		for (const tool of FILE_TOOLS) {
			this.tools.set(tool, piFileTool(tool, file));
			this.registerAliases(tool);
		}
	}

	readonly registrar: ToolRegistrar = { registerTool: (tool) => this.add(tool as unknown as AnyTool) };

	/** Register one of this extension's tools, under every name it can have. */
	add(tool: AnyTool): void {
		this.register(tool.name, tool);
		this.tools.set(tool.name as CanonicalTool, tool);
		if (!this.options.enabled) return;
		this.registerAliases(tool.name as CanonicalTool);
	}

	/** The name the current model reads for a tool, or would in a child that may only call `allowed`. */
	name(tool: CanonicalTool, allowed?: ReadonlySet<string>): string {
		if (allowed && this.family === "gpt" && CODEX_NEEDS[tool]?.some((needed) => !allowed.has(needed))) return tool;
		return this.current.get(tool) ?? tool;
	}

	/** Our own prompt text, with the tools named for the current model. */
	text(text: string): string {
		return renderNames(text, this.family, (tool) => this.name(tool));
	}

	/** Give the active tools the names this model knows. */
	apply(model: NamedModel | null | undefined): void {
		this.family = this.options.enabled ? familyOf(model) : null;
		this.current.clear();
		const available = new Map(this.pi.getAllTools().map((tool) => [tool.name, tool]));
		const before = this.pi.getActiveTools();
		const after: string[] = [];
		const wantedTools = new Set(this.options.enabled ? before.flatMap(canonicalNames) : before);
		// A resumed session can bring back an alias of a `bash` that is now excluded.
		if (!available.has("bash")) wantedTools.delete("bash");
		this.withShellTools(wantedTools);
		const { allowed } = this.options;
		const usable = (tool: CanonicalTool): boolean => {
			const info = available.get(tool);
			return info !== undefined && wantedTools.has(tool) && (!allowed || allowed.has(tool)) && !this.isForeign(tool, info.sourceInfo.source);
		};
		const freeform = (model?.compat as { supportsOpenAIGrammarTools?: boolean } | undefined)?.supportsOpenAIGrammarTools === true;
		/** Whether this model can do a file tool's job the way Codex does. */
		const asCodex = (tool: CanonicalTool): boolean => freeform && !!CODEX_NEEDS[tool]?.every(usable);
		for (const canonical of wantedTools) {
			const tool = canonical as CanonicalTool;
			// Also drops an alias whose own tool is excluded from this session.
			const info = available.get(tool);
			if (!info) continue;
			if (!this.tools.has(tool) || this.isForeign(tool, info.sourceInfo.source)) {
				after.push(canonical);
				continue;
			}
			// A `--tools` list may name the tool and not its alias.
			const wanted = nameFor(tool, this.family);
			const kept = this.family === "gpt" && (FILE_TOOLS as readonly string[]).includes(tool) && !asCodex(tool);
			const family = this.family && !kept && available.has(wanted) ? this.family : null;
			const name = family ? wanted : tool;
			// Claude has one name for stopping a shell and a subagent, GPT one for `edit` and `write`.
			if (after.includes(name)) {
				this.current.set(tool, name);
				continue;
			}
			const definition = this.definition(tool, family);
			// Pi's own file tool stays in place until a family needs its name.
			const builtin = definition === this.tools.get(tool) && !this.registered.has(name);
			if (!builtin && this.registered.get(name) !== definition) this.register(name, definition);
			this.current.set(tool, name);
			after.push(name);
		}
		// Registering may have activated more than what was active before.
		const now = this.pi.getActiveTools();
		if (now.length !== after.length || now.some((name, index) => name !== after[index])) this.pi.setActiveTools(after);
	}

	/**
	 * §17. The shell tools follow `bash`: with it they are the ones this model has,
	 * without it there are none, because each of them can run or end a command.
	 */
	private withShellTools(active: Set<string>): void {
		for (const tool of SHELL_TOOLS) active.delete(tool);
		if (!this.tools.has("bash") || !active.has("bash")) return;
		for (const tool of SHELL_TOOLS) if (hasShellTool(tool, this.family)) active.add(tool);
	}

	/**
	 * Pi writes the skills section only next to a tool called `read` or `bash`,
	 * and names that tool in it. With `Read`, or a GPT that reads through its
	 * shell, it is ours to keep.
	 */
	withSkills(systemPrompt: string, skills: readonly Skill[] | undefined): string {
		const read = this.current.has("read") && this.name("read") !== NAMES.read.gpt ? this.name("read") : this.name("bash");
		if (read === "read" || read === "bash") return systemPrompt;
		const hint = `Use the ${read} tool to load a skill's file`;
		if (systemPrompt.includes("\n<skills>\n")) {
			return systemPrompt.replace("Use bash to load a skill's file", () => hint);
		}
		const list = formatSkillsForPrompt([...(skills ?? [])]).trim();
		if (!list) return systemPrompt;
		const section = `<skills>\n${list.replace("Use the read tool to load a skill's file", () => hint)}\n</skills>`;
		// Where pi puts it: ahead of the sections that say which model and folder this is.
		const next = systemPrompt.search(/\n<(model|cwd)>\n/);
		if (next === -1) return `${systemPrompt}\n\n${section}`;
		const head = systemPrompt.slice(0, next).replace(/\n+$/, "");
		return `${head}\n\n${section}\n${systemPrompt.slice(next)}`;
	}

	/** Another extension's own `read`, `edit` or `write` is not ours to rename. */
	private isForeign(tool: CanonicalTool, source: string): boolean {
		return (FILE_TOOLS as readonly string[]).includes(tool) && !this.registered.has(tool) && source !== "builtin";
	}

	private registerAliases(tool: CanonicalTool): void {
		for (const family of FAMILIES) {
			const name = (NAMES[tool] as Partial<Record<Family, string>>)[family];
			if (!name || name === tool || this.registered.has(name)) continue;
			this.register(name, this.definition(tool, family));
		}
	}

	private register(name: string, tool: AnyTool): void {
		this.registered.set(name, tool);
		this.pi.registerTool(tool as Parameters<ExtensionAPI["registerTool"]>[0]);
	}

	/** One object per tool and family, so an unchanged one is not registered again. */
	private definition(tool: CanonicalTool, family: Family | null): AnyTool {
		const base = this.tools.get(tool)!;
		const face = family && (FACES[tool] as Partial<Record<Family, (typeof FACES)[CanonicalTool]["claude"]>>)[family];
		if (!family || !face) return base;
		const key = `${family}:${tool}`;
		const cached = this.faces.get(key);
		if (cached) return cached;

		if (face.tool) {
			const own = { ...face.tool(), defaultActive: false };
			for (const other of Object.keys(NAMES) as CanonicalTool[]) {
				if (nameFor(other, family) === own.name) this.faces.set(`${family}:${other}`, own);
			}
			return own;
		}
		const name = nameFor(tool, family);
		const render = (text: string) => renderNames(text, family, (other) => nameFor(other, family));
		const toArgs = (params: unknown) => (face.toArgs ? face.toArgs(params) : params);
		const toRenderArgs = (params: unknown) => (face.toRenderArgs ? face.toRenderArgs(params) : toArgs(params));
		const { prepareArguments, renderCall, renderResult, ...rest } = base;
		const definition: AnyTool = {
			...rest,
			name,
			defaultActive: name === tool ? base.defaultActive : false,
			description: render(face.description ?? base.description),
			promptSnippet: face.snippet ?? (base.promptSnippet && render(base.promptSnippet)),
			promptGuidelines: (face.guidelines ?? base.promptGuidelines)?.map(render),
			parameters: face.parameters ?? base.parameters,
			// The tool's own preparation is for its own parameters.
			...(face.parameters || !prepareArguments ? {} : { prepareArguments }),
			execute: (id, params, signal, onUpdate, ctx) =>
				face.execute
					? face.execute(base, id, params, signal, onUpdate, ctx)
					: base.execute(id, toArgs(params), signal, onUpdate, ctx),
			...(renderCall
				? {
						renderCall: (args, theme, context) =>
							renderCall(toRenderArgs(args), theme, { ...context, args: toRenderArgs(context.args) }),
					}
				: {}),
			...(renderResult
				? {
						renderResult: (result, options, theme, context) =>
							renderResult(result, options, theme, { ...context, args: toRenderArgs(context.args) }),
					}
				: {}),
		};
		this.faces.set(key, definition);
		return definition;
	}
}
