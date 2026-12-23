/**
 * §3. Configuration.
 *
 * The list below is exhaustive: the extension reads no setting that is not in
 * it. A project file overrides the global one field by field.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

import { ENV } from "../agents/env.js";

export interface TodosSettings {
	/** §3. The TODO block, the watcher and the widget. */
	enabled: boolean;
	/** §3. Whether the widget is shown at session start. */
	widget: boolean;
	/** §4. Replaces the base directory. Empty means `<agent dir>/todos`. */
	dir: string;
}

export interface SubagentsSettings {
	enabled: boolean;
	/** §3. Maximum nesting depth, the root counting as one. */
	maxDepth: number;
	/** §3, §7. How many children one agent may have running at once. */
	maxRunning: number;
	/** §3, §8. How long a child may send nothing mid-run before it is stopped. */
	silenceTimeoutMs: number;
	/** §6. More agent directories, read before `~/.pi/agents`. Global file only. */
	agentDirs: string[];
	/** Required infrastructure for every child. Global settings only. */
	sharedExtensions: string[];
	sharedTools: string[];
}

export interface AskSettings {
	enabled: boolean;
	/** §12. Ring the bell and post a desktop notification when a question shows. */
	notify: boolean;
}

/** §7. Where a `worktree: true` child works. */
export interface WorktreesSettings {
	/**
	 * The directory that holds the worktrees. `{repo}` is the root of the main
	 * checkout, also when the parent works in a linked worktree, `{repoName}` its
	 * directory name, and a leading `~/` the home directory. The result must be
	 * absolute.
	 */
	dir: string;
	/** `head`: the parent's current commit. `fresh`: the remote's default branch as last fetched. */
	baseRef: "head" | "fresh";
	/** The branch is this prefix plus the worktree's name, `<type>-<8 characters of the uuid>`. */
	branchPrefix: string;
}

/** §17. */
export interface ShellsSettings {
	/** `bash` with background commands, `monitor` and the tools that go with them. Off: Pi's own `bash`. */
	enabled: boolean;
}

/** §15. What the tools are called. */
export interface ToolsSettings {
	/** `native`: the names of the model's own harness. `pi`: the same names for every model. */
	naming: "native" | "pi";
}

export interface Settings {
	todos: TodosSettings;
	subagents: SubagentsSettings;
	ask: AskSettings;
	worktrees: WorktreesSettings;
	tools: ToolsSettings;
	shells: ShellsSettings;
}

export const DEFAULT_SETTINGS: Settings = {
	todos: { enabled: true, widget: true, dir: "" },
	subagents: {
		enabled: true, maxDepth: 3, maxRunning: 8, silenceTimeoutMs: 10 * 60 * 1000,
		agentDirs: [], sharedExtensions: [], sharedTools: [],
	},
	ask: { enabled: true, notify: true },
	worktrees: { dir: "{repo}/.pi/worktrees", baseRef: "head", branchPrefix: "taskforce/" },
	tools: { naming: "native" },
	shells: { enabled: true },
};

export const PROJECT_SETTINGS_FILE = "pi-taskforce.json";

export function globalSettingsPath(configDirName = ".pi"): string {
	return join(homedir(), configDirName, "config", "pi-taskforce", "settings.json");
}

export function projectSettingsPath(cwd: string, configDirName = ".pi"): string {
	return join(cwd, configDirName, PROJECT_SETTINGS_FILE);
}

/** §3. An explicit settings file replaces the global one for this process tree. */
export function configuredSettingsPath(env: NodeJS.ProcessEnv = process.env): string | undefined {
	const raw = env[ENV.config];
	if (raw === undefined) return undefined;
	const value = raw.trim();
	if (!value) throw new Error(`pi-taskforce: ${ENV.config} must name a settings file`);
	const path =
		value === "~" ? homedir() : value.startsWith("~/") ? join(homedir(), value.slice(2)) : value;
	if (!isAbsolute(path)) {
		throw new Error(`pi-taskforce: ${ENV.config} must be an absolute or ~/ path, not ${JSON.stringify(raw)}`);
	}
	return path;
}

type SettingsPatch = {
	todos?: Partial<TodosSettings>;
	subagents?: Partial<SubagentsSettings>;
	ask?: Partial<AskSettings>;
	worktrees?: Partial<WorktreesSettings>;
	tools?: Partial<ToolsSettings>;
	shells?: Partial<ShellsSettings>;
};

/** §3. The project file is read only for a trusted project (`config/trust.ts`). */
export function loadSettings(
	cwd: string,
	configDirName = ".pi",
	projectTrusted = true,
	env: NodeJS.ProcessEnv = process.env,
): Settings {
	const explicit = configuredSettingsPath(env);
	const global = explicit ? readExplicitPatch(explicit) : readPatch(globalSettingsPath(configDirName));
	const project = projectTrusted ? readPatch(projectSettingsPath(cwd, configDirName)) : {};
	// §6. Which folders hold agent definitions is the user's choice, never a project's.
	if (project.subagents && typeof project.subagents === "object") {
		delete project.subagents.agentDirs;
		delete project.subagents.sharedExtensions;
		delete project.subagents.sharedTools;
	}
	return normalize(merge(merge(DEFAULT_SETTINGS, global), project));
}

function readPatch(path: string): SettingsPatch {
	if (!existsSync(path)) return {};
	try {
		const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
		return parsed && typeof parsed === "object" ? (parsed as SettingsPatch) : {};
	} catch {
		// §3. A file that does not parse leaves the defaults in place.
		return {};
	}
}

const SECTION_KEYS = {
	todos: new Set(["enabled", "widget", "dir"]),
	subagents: new Set([
		"enabled", "maxDepth", "maxRunning", "silenceTimeoutMs",
		"agentDirs", "sharedExtensions", "sharedTools",
	]),
	ask: new Set(["enabled", "notify"]),
	worktrees: new Set(["dir", "baseRef", "branchPrefix"]),
	tools: new Set(["naming"]),
	shells: new Set(["enabled"]),
} as const;
const BOOLEAN_KEYS = new Set(["enabled", "widget", "notify"]);
const NUMBER_KEYS = new Set(["maxDepth", "maxRunning", "silenceTimeoutMs"]);
const STRING_KEYS = new Set(["dir", "branchPrefix"]);
const STRING_LIST_KEYS = new Set(["agentDirs", "sharedExtensions", "sharedTools"]);

/**
 * §3. An explicitly selected file is a deliberate opt-in, so a typo is an
 * error rather than a silent fallback to defaults. Global and project files keep
 * their permissive historical behavior.
 */
function readExplicitPatch(path: string): SettingsPatch {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		throw new Error(`pi-taskforce: cannot read ${ENV.config} ${path}: ${(error as Error).message}`);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (error) {
		throw new Error(`pi-taskforce: invalid ${ENV.config} ${path}: ${(error as Error).message}`);
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error(`pi-taskforce: invalid ${ENV.config} ${path}: expected a JSON object`);
	}
	const patch = parsed as Record<string, unknown>;
	for (const key of Object.keys(patch)) {
		if (!(key in SECTION_KEYS)) {
			throw new Error(`pi-taskforce: invalid ${ENV.config} ${path}: unknown setting '${key}'`);
		}
	}
	for (const [section, allowed] of Object.entries(SECTION_KEYS)) {
		const value = patch[section];
		if (value === undefined) continue;
		if (!value || typeof value !== "object" || Array.isArray(value)) {
			throw new Error(`pi-taskforce: invalid ${ENV.config} ${path}: '${section}' must be an object`);
		}
		for (const [key, item] of Object.entries(value)) {
			if (!allowed.has(key as never)) {
				throw new Error(`pi-taskforce: invalid ${ENV.config} ${path}: unknown setting '${section}.${key}'`);
			}
			if (BOOLEAN_KEYS.has(key) && typeof item !== "boolean") {
				throw new Error(`pi-taskforce: invalid ${ENV.config} ${path}: '${section}.${key}' must be a boolean`);
			}
			if (NUMBER_KEYS.has(key) && (typeof item !== "number" || !Number.isFinite(item))) {
				throw new Error(`pi-taskforce: invalid ${ENV.config} ${path}: '${section}.${key}' must be a number`);
			}
			if (STRING_KEYS.has(key) && typeof item !== "string") {
				throw new Error(`pi-taskforce: invalid ${ENV.config} ${path}: '${section}.${key}' must be a string`);
			}
			if (key === "baseRef" && item !== "head" && item !== "fresh") {
				throw new Error(`pi-taskforce: invalid ${ENV.config} ${path}: '${section}.${key}' must be "head" or "fresh"`);
			}
			if (key === "naming" && item !== "native" && item !== "pi") {
				throw new Error(`pi-taskforce: invalid ${ENV.config} ${path}: '${section}.${key}' must be "native" or "pi"`);
			}
			if (STRING_LIST_KEYS.has(key) && (!Array.isArray(item) || item.some((entry) => typeof entry !== "string"))) {
				throw new Error(`pi-taskforce: invalid ${ENV.config} ${path}: '${section}.${key}' must be an array of strings`);
			}
		}
	}
	return patch as SettingsPatch;
}

function merge(base: Settings, patch: SettingsPatch): Settings {
	return {
		todos: { ...base.todos, ...patch.todos },
		subagents: { ...base.subagents, ...patch.subagents },
		ask: { ...base.ask, ...patch.ask },
		worktrees: { ...base.worktrees, ...patch.worktrees },
		tools: { ...base.tools, ...patch.tools },
		shells: { ...base.shells, ...patch.shells },
	};
}

/** Only known keys survive, and numbers are clamped (§3). */
function normalize(settings: Settings): Settings {
	return {
		todos: {
			enabled: Boolean(settings.todos.enabled),
			widget: Boolean(settings.todos.widget),
			dir: typeof settings.todos.dir === "string" ? settings.todos.dir : "",
		},
		subagents: {
			enabled: Boolean(settings.subagents.enabled),
			maxDepth: clampInt(settings.subagents.maxDepth, 1, 16, 3),
			maxRunning: clampInt(settings.subagents.maxRunning, 1, 64, 8),
			silenceTimeoutMs: clampInt(settings.subagents.silenceTimeoutMs, 10_000, 86_400_000, 600_000),
			agentDirs: agentDirList(settings.subagents.agentDirs),
			sharedExtensions: stringList(settings.subagents.sharedExtensions),
			sharedTools: stringList(settings.subagents.sharedTools),
		},
		ask: { enabled: Boolean(settings.ask.enabled), notify: Boolean(settings.ask.notify) },
		worktrees: {
			dir: nonEmpty(settings.worktrees.dir, DEFAULT_SETTINGS.worktrees.dir),
			baseRef: settings.worktrees.baseRef === "fresh" ? "fresh" : "head",
			branchPrefix: branchPrefix(settings.worktrees.branchPrefix),
		},
		tools: { naming: settings.tools.naming === "pi" ? "pi" : "native" },
		shells: { enabled: Boolean(settings.shells.enabled) },
	};
}

function nonEmpty(value: unknown, fallback: string): string {
	return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

/** §7. A prefix git accepts in a branch name; anything else falls back to the default. */
function branchPrefix(value: unknown): string {
	const prefix = typeof value === "string" ? value.trim() : "";
	return /^[A-Za-z0-9._/-]*$/.test(prefix) && !prefix.startsWith("/") && !prefix.includes("..") && !prefix.includes("//")
		? prefix
		: DEFAULT_SETTINGS.worktrees.branchPrefix;
}

/** §6. Absolute paths and `~/` paths; anything else is dropped. */
function agentDirList(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	const out: string[] = [];
	for (const entry of value) {
		if (typeof entry !== "string") continue;
		const trimmed = entry.trim();
		const path = trimmed === "~" ? homedir() : trimmed.startsWith("~/") ? join(homedir(), trimmed.slice(2)) : trimmed;
		if (isAbsolute(path) && !out.includes(path)) out.push(path);
	}
	return out;
}

function stringList(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return [...new Set(value
		.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
		.map((item) => item.trim()))];
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
	const number = typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : fallback;
	return Math.min(max, Math.max(min, number));
}
