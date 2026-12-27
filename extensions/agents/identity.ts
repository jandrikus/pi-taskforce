/**
 * §6. The opening of a child's system prompt: which identity replaces pi's own,
 * and the replacement itself. A root session's opening belongs to its launcher.
 */

import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";

import type { ContextWithSystemEvent } from "@earendil-works/pi-coding-agent";

type AgentMessage = ContextWithSystemEvent["messages"][number];

/** The agent's own `identity`. Set but empty removes pi's opening. */
export const ENV_IDENTITY = "PI_TASKFORCE_IDENTITY";
/** HarnessKit's profile identity, an absolute file path that every descendant inherits. */
export const ENV_IDENTITY_FILE = "HK_IDENTITY_FILE";

/**
 * HarnessKit's extension keeps the file it applies to this process under this
 * key. A pi started from a shell inherits the variable but not this, and it does
 * not have the profile's opening itself.
 */
export const PROFILE_MARKER = Symbol.for("harnesskit.identity-file");

/** Whether this root session runs under the profile that `HK_IDENTITY_FILE` belongs to. */
export function ownsProfileIdentity(source: NodeJS.ProcessEnv = process.env): boolean {
	const file = source[ENV_IDENTITY_FILE];
	return file !== undefined && (globalThis as Record<symbol, unknown>)[PROFILE_MARKER] === file;
}

/** Starts every identity warning, so that a parent can recognize one and pass it on. */
export const IDENTITY_WARNING_PREFIX = "pi-taskforce: identity: ";

/** pi's opening paragraph, exactly. Any other opening is somebody's own text. */
export const NATIVE_OPENING =
	"You are a coding assistant running inside pi, a coding agent harness. Help users inspect files, run commands, and modify code.";

export interface IdentityChoice {
	/** `null` keeps pi's opening; an empty string removes it. */
	identity: string | null;
	problem: string | null;
}

/** §6. The agent's own identity wins over the profile's. Without either, pi's opening stays. */
export function chooseIdentity(source: NodeJS.ProcessEnv = process.env): IdentityChoice {
	const own = source[ENV_IDENTITY];
	if (own !== undefined) return { identity: own.trim(), problem: null };
	const path = source[ENV_IDENTITY_FILE];
	if (path === undefined) return { identity: null, problem: null };
	if (!isAbsolute(path)) {
		return { identity: null, problem: `${ENV_IDENTITY_FILE} must be an absolute path, so pi's opening was kept.` };
	}
	try {
		const text = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(path));
		return { identity: text.trim(), problem: null };
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		return { identity: null, problem: `could not read ${path}, so pi's opening was kept: ${reason}` };
	}
}

/**
 * Replaces pi's own opening in the messages of one request, and touches nothing
 * else in them. pi records its own opening, so this runs for every request.
 */
export function replaceOpening(messages: readonly AgentMessage[], identity: string): AgentMessage[] {
	return messages.map((message, index) => {
		if (message.role !== "system" || message.sections?.preamble !== NATIVE_OPENING) return message;
		const { preamble: _, ...rest } = message.sections;
		if (identity) return { ...message, sections: { ...message.sections, preamble: identity } };
		// A later message only says what changed, so there a removal has to be said.
		return { ...message, sections: index === 0 ? rest : { preamble: null, ...rest } };
	});
}

/** The same in a prompt that is one text. `null` when it does not start with pi's opening. */
export function replaceOpeningText(prompt: string, identity: string): string | null {
	if (prompt === NATIVE_OPENING) return identity;
	if (!prompt.startsWith(`${NATIVE_OPENING}\n\n`)) return null;
	const rest = prompt.slice(NATIVE_OPENING.length + 2);
	return identity ? `${identity}\n\n${rest}` : rest;
}
