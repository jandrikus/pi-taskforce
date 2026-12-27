/**
 * §6. The opening of a child's system prompt: which identity replaces pi's own,
 * and the replacement itself. A root session's opening belongs to its launcher.
 */

import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";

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

/** Replaces pi's own opening and nothing else. Returns `null` when the prompt does not start with it. */
export function replaceOpening(systemPrompt: string, identity: string, customPrompt?: string): string | null {
	if (customPrompt) return null;
	if (systemPrompt === NATIVE_OPENING) return identity;
	if (!systemPrompt.startsWith(`${NATIVE_OPENING}\n\n`)) return null;
	const rest = systemPrompt.slice(NATIVE_OPENING.length + 2);
	return identity ? `${identity}\n\n${rest}` : rest;
}
