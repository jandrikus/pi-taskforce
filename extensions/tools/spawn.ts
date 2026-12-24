/** §7. One delegation tool. Agent types select defaults, not different call arguments. */

import { Type } from "typebox";

import { delegationProblem } from "../agents/definitions.js";
import type { Orchestration } from "../agents/orchestration.js";
import type { ToolRegistrar } from "../naming/naming.js";
import type { Taskforce } from "../runtime.js";

export interface SpawnRegistration {
	/** Types described in this agent's prompt, inherited verbatim by forked children. */
	allowed: (name: string) => boolean;
	/** False for an isolated agent without spawning capability. */
	registerRoster: boolean;
}

/** The structured result of a started subagent, for frontends (§16). */
export interface SpawnDetails {
	agentId: string;
	type: string;
	/** The child's Pi session file; null when this session is not saved to disk. */
	sessionFile: string | null;
}

type SpawnResultDetails = SpawnDetails | { refused: true } | Record<string, never>;

export function registerSpawnTools(
	pi: ToolRegistrar,
	tf: Taskforce,
	orchestration: Orchestration,
	registration: SpawnRegistration,
): void {
	if (!registration.registerRoster) return;

	const available = [...tf.catalog.byName.values()].filter((definition) => registration.allowed(definition.name));
	const flat = (text: string) => text.replace(/\s+/g, " ").trim();
	// The parent reads when to use each type here; the child never sees these lines.
	const types = available.map((definition) => [
		`- ${definition.name}: ${flat(definition.promptSnippet ?? definition.label)}`,
		...definition.promptGuidelines.map((line) => `  - ${flat(line)}`),
	].join("\n"));
	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		description:
			"Start a subagent with a complete, self-contained goal. Type selects its model, tools, " +
			"instructions and defaults. Unless forked, it knows only what the goal tells it. Its final message " +
			"is its report.\n\n" +
			(types.length > 0 ? `Available types:\n${types.join("\n")}` : "Available types: none."),
		promptSnippet: available.length > 0 ? "Start a typed subagent with a self-contained goal" : undefined,
		parameters: Type.Object({
			type: Type.Optional(Type.String({ default: "general", description: "Agent type. Default general" })),
			advisor: Type.Optional(Type.String({ minLength: 1, description: "Grant this non-forked worker consultation with your direct design-advisor child, by uuid" })),
			goal: Type.String({ minLength: 1, description: "Complete goal, context, constraints and how to verify the result" }),
			fork: Type.Optional(Type.Boolean({ description: "Override the type's default. true copies your conversation into the child" })),
			worktree: Type.Optional(Type.Boolean({ description: "true runs the child in its own git worktree and branch, from your last commit by default: your uncommitted changes are not in it. Removed again if the child changed nothing. Use it for each of two or more children that edit the same repository" })),
			worktreeName: Type.Optional(Type.String({ minLength: 1, description: "Name for the worktree, used for its directory and branch instead of a generated one. Implies a worktree. Refused when the directory or branch exists already" })),
		}, { additionalProperties: false }),
		async execute(_id, params): Promise<{ content: Array<{ type: "text"; text: string }>; details: SpawnResultDetails }> {
			const refuse = (body: string) => ({
				content: [{ type: "text" as const, text: body }], details: { refused: true as const },
			});
			const type = params.type ?? "general";
			const definition = tf.catalog.byName.get(type);
			if (!definition) {
				return refuse(`Unknown or disabled agent type \`${type}\`. Available types: ${[...tf.catalog.byName.keys()].join(", ") || "none"}.`);
			}
			if (typeof params.goal !== "string" || params.goal.trim().length === 0) {
				return refuse("subagent needs a non-empty goal describing the complete task.");
			}
			const problem = delegationProblem(definition);
			if (problem) return refuse(problem);
			const controls = {
				...(params.advisor !== undefined ? { advisor: params.advisor } : {}),
				fork: params.fork ?? definition.fork,
				...(params.worktree || params.worktreeName !== undefined ? { worktree: true } : {}),
				...(params.worktreeName !== undefined ? { worktreeName: params.worktreeName } : {}),
			};
			const { text, child } = await orchestration.spawn(definition, params.goal, controls);
			// §16. A frontend links the call to the child's own transcript through
			// these details; the model reads only the text.
			const details: SpawnResultDetails = child
				? { agentId: child.uuid, type: definition.name, sessionFile: child.sessionFile }
				: {};
			return { content: [{ type: "text" as const, text }], details };
		},
	});
}
