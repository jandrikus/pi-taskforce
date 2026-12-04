/** §7. One delegation tool. Agent types select defaults, not different call arguments. */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { delegationProblem } from "../agents/definitions.js";
import type { Orchestration } from "../agents/orchestration.js";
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
	pi: ExtensionAPI,
	tf: Taskforce,
	orchestration: Orchestration,
	registration: SpawnRegistration,
): void {
	if (!registration.registerRoster) return;

	const available = [...tf.catalog.byName.values()].filter((definition) => registration.allowed(definition.name));
	const types = available.map((definition) =>
		`${definition.name}: ${(definition.promptSnippet ?? definition.label).replace(/\s+/g, " ")}`,
	);
	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		description:
			"Start a subagent with a complete, self-contained goal. Type selects its model, tools, " +
			"instructions and defaults. Unless forked, it knows only what the goal tells it. Its final message " +
			"is its report.\n\n" +
			`Available types: ${types.length > 0 ? types.join("; ") : "none"}.`,
		promptSnippet: available.length > 0 ? "Start a typed subagent with a self-contained goal" : undefined,
		parameters: Type.Object({
			type: Type.Optional(Type.String({ default: "general", description: "Agent type. Default general" })),
			advisor: Type.Optional(Type.String({ minLength: 1, description: "Grant this non-forked worker consultation with your direct design-advisor child, by uuid" })),
			goal: Type.String({ minLength: 1, description: "Complete goal, context, constraints and how to verify the result" }),
			fork: Type.Optional(Type.Boolean({ description: "Override the type's default. true copies your conversation into the child" })),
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
