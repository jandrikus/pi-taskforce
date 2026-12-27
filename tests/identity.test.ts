/** §6. A child's identity replaces pi's own opening, and nobody else's text. */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { parseDefinition } from "../extensions/agents/definitions.js";
import { chooseIdentity, ENV_IDENTITY, ENV_IDENTITY_FILE, IDENTITY_WARNING_PREFIX, NATIVE_OPENING, PROFILE_MARKER, replaceOpening } from "../extensions/agents/identity.js";
import type { AgentRecord } from "../extensions/agents/records.js";
import { Supervisor } from "../extensions/agents/supervisor.js";
import { start, CLAUDE } from "./setup/session.js";

const extension = fileURLToPath(new URL("../extensions/index.ts", import.meta.url));
const probe = fileURLToPath(new URL("./fixtures/ask-probe.ts", import.meta.url));
const entry = process.argv[1]!;

let dir: string;
let profile: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "taskforce-identity-"));
	profile = join(dir, "identity.md");
	writeFileSync(profile, "\nYou are the profile.\n\nSecond paragraph.\n");
});
afterEach(() => {
	delete (globalThis as any)[PROFILE_MARKER];
	process.argv[1] = entry;
	vi.unstubAllEnvs();
	rmSync(dir, { recursive: true, force: true });
});

/** What hk-pi and its extension do in a root. */
const useProfile = (file: string) => {
	vi.stubEnv(ENV_IDENTITY_FILE, file);
	(globalThis as any)[PROFILE_MARKER] = file;
};

const definitionWith = (identity: string) =>
	parseDefinition(`name: scout\nlabel: Scout\nappendSystemPrompt: APPENDED TEXT\n${identity}`, "/scout.yml", "user");

function supervisor(onIdentityWarning: (message: string) => void = () => {}, parentUuid: string | null = null) {
	const parent = SessionManager.create(dir, join(dir, "sessions"), { id: "parent" });
	const self: AgentRecord = {
		uuid: "parent", parentUuid, type: null, failed: false, sessionFile: parent.getSessionFile()!,
		spawnedAt: 0, depth: 1, forked: false,
	};
	return {
		child: { ...self, uuid: "child", parentUuid: "parent", type: "scout", depth: 2, sessionFile: null } as AgentRecord,
		supervisor: new Supervisor({
			cwd: dir, self, features: { todos: false, subagents: true, ask: true, shells: true },
			maxDepth: 3, maxRunning: 4, sharedExtensions: [probe], sharedTools: [], silenceTimeoutMs: 60_000,
			forkPath: false, sessionFile: self.sessionFile, extensionEntry: extension, parentAppendSystemPrompt: null,
			spawnable: null, projectTrusted: true, inheritedPrompt: null,
			parentModel: () => ({ model: { provider: "synthetic", id: "fake-1" }, thinking: "off" }),
		}, {
			registerChild: () => {}, recordSessionFile: () => {}, recordFailed: () => {}, onAsk: () => {},
			onRunEnd: () => {}, onUpdate: () => {}, hasChildren: () => false, onIdentityWarning,
		}),
	};
}

describe("replacing the opening", () => {
	it("replaces or removes pi's opening and keeps every byte after it", () => {
		const rest = "<tools>\n- read\n</tools>\n\n<cwd>\n/work\n</cwd>\n";
		expect(replaceOpening(`${NATIVE_OPENING}\n\n${rest}`, "Me.")).toBe(`Me.\n\n${rest}`);
		expect(replaceOpening(`${NATIVE_OPENING}\n\n${rest}`, "")).toBe(rest);
		expect(replaceOpening(NATIVE_OPENING, "Me.")).toBe("Me.");
	});

	it("leaves every other opening alone", () => {
		expect(replaceOpening("You are somebody else.\n\nRules", "Me.")).toBeNull();
		expect(replaceOpening(`${NATIVE_OPENING} And more.\n\nRules`, "Me.")).toBeNull();
		expect(replaceOpening(`Preface\n\n${NATIVE_OPENING}\n\nRules`, "Me.")).toBeNull();
		const custom = `${NATIVE_OPENING}\n\nMy own SYSTEM.md`;
		expect(replaceOpening(custom, "Me.", custom)).toBeNull();
	});
});

describe("choosing the identity", () => {
	it("takes the agent's own, even empty, before the profile's, and pi's own last", () => {
		expect(chooseIdentity({ [ENV_IDENTITY]: "Me.", [ENV_IDENTITY_FILE]: profile })).toEqual({ identity: "Me.", problem: null });
		expect(chooseIdentity({ [ENV_IDENTITY]: "", [ENV_IDENTITY_FILE]: profile })).toEqual({ identity: "", problem: null });
		expect(chooseIdentity({ [ENV_IDENTITY_FILE]: profile })).toEqual({ identity: "You are the profile.\n\nSecond paragraph.", problem: null });
		expect(chooseIdentity({})).toEqual({ identity: null, problem: null });
	});

	it("reads an empty profile as removal, and keeps pi's opening on a bad file", () => {
		writeFileSync(profile, " \n");
		expect(chooseIdentity({ [ENV_IDENTITY_FILE]: profile })).toEqual({ identity: "", problem: null });
		writeFileSync(profile, Buffer.from([0xff, 0xfe, 0x41]));
		for (const path of [profile, join(dir, "missing.md"), "identity.md", ""]) {
			const choice = chooseIdentity({ [ENV_IDENTITY_FILE]: path });
			expect(choice.identity).toBeNull();
			expect(choice.problem).toBeTruthy();
		}
	});

	it("tells an empty identity from an absent one in a definition", () => {
		expect(definitionWith('identity: ""').identity).toBe("");
		expect(definitionWith("").identity).toBeNull();
		expect(definitionWith("identity:").identity).toBeNull();
	});
});

describe("what a launch passes down", () => {
	const launch = (identity: string, fork = false, parentUuid: string | null = "root") => {
		const { supervisor: sup, child } = supervisor(undefined, parentUuid);
		try {
			return (sup as any).buildLaunchSpec(definitionWith(identity), { controls: { fork } }, child, "task").env as NodeJS.ProcessEnv;
		} finally { sup.cleanUp(); }
	};

	it("gives a nested child the profile, not its parent's own identity", () => {
		vi.stubEnv(ENV_IDENTITY, "The parent.");
		vi.stubEnv(ENV_IDENTITY_FILE, profile);
		expect(launch("")).not.toHaveProperty(ENV_IDENTITY);
		expect(launch("")[ENV_IDENTITY_FILE]).toBe(profile);
		expect(launch('identity: ""')[ENV_IDENTITY]).toBe("");
	});

	it("passes a root's profile on only when that root has it", () => {
		// A plain pi started from a shell of an hk-pi session.
		vi.stubEnv(ENV_IDENTITY_FILE, profile);
		expect(launch("", false, null)).not.toHaveProperty(ENV_IDENTITY_FILE);
		expect(launch("", true, null)).not.toHaveProperty(ENV_IDENTITY_FILE);
		useProfile(profile);
		expect(launch("", false, null)[ENV_IDENTITY_FILE]).toBe(profile);
		vi.stubEnv(ENV_IDENTITY_FILE, "/another/identity.md");
		expect(launch("", false, null)).not.toHaveProperty(ENV_IDENTITY_FILE);
	});

	it("gives a fork the opening of its parent", () => {
		vi.stubEnv(ENV_IDENTITY_FILE, profile);
		expect(launch("identity: Me.", true)).not.toHaveProperty(ENV_IDENTITY);
		vi.stubEnv(ENV_IDENTITY, "The parent.");
		expect(launch("identity: Me.", true)[ENV_IDENTITY]).toBe("The parent.");
	});
});

it("leaves a root session's opening to its launcher", async () => {
	vi.stubEnv(ENV_IDENTITY_FILE, profile);
	const { run, seen } = await start(CLAUDE);
	await run();
	expect(seen[0]!.system).toContain(NATIVE_OPENING);
	expect(seen[0]!.system).not.toContain("You are the profile.");
});

it("shows a child's warning in the session that has the screen", async () => {
	vi.stubEnv("FAKE_PI_SCRIPT", "identity-warning");
	process.argv[1] = fileURLToPath(new URL("./fixtures/fake-pi.mjs", import.meta.url));
	const notify = vi.fn();
	const uiContext = { notify, setStatus: () => {}, setWidget: () => {}, theme: { fg: (_: string, text: string) => text } };
	const { run } = await start(CLAUDE, { bindings: { mode: "print", uiContext } });
	await run({ name: "Agent", arguments: { description: "look", prompt: "Look around", subagent_type: "general" } });
	expect(notify).toHaveBeenCalledWith(`${IDENTITY_WARNING_PREFIX}not applied`, "warning");
	expect(notify).not.toHaveBeenCalledWith("something else", expect.anything());
});

it("writes a child's warning to stderr without a screen", async () => {
	vi.stubEnv("FAKE_PI_SCRIPT", "identity-warning");
	process.argv[1] = fileURLToPath(new URL("./fixtures/fake-pi.mjs", import.meta.url));
	const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
	const { run } = await start(CLAUDE, { bindings: { mode: "print" } });
	await run({ name: "Agent", arguments: { description: "look", prompt: "Look around", subagent_type: "general" } });
	const written = stderr.mock.calls.map(([text]) => text);
	stderr.mockRestore();
	expect(written).toContain(`${IDENTITY_WARNING_PREFIX}not applied\n`);
	expect(written.join("")).not.toContain("something else");
});

describe("a real child process", () => {
	// The child loads only this extension and the synthetic model, so no HarnessKit extension helps it.
	async function childPrompt(identity: string, systemMd?: string) {
		const agentDir = join(dir, "agent");
		mkdirSync(agentDir);
		if (systemMd) writeFileSync(join(agentDir, "SYSTEM.md"), systemMd);
		const config = join(dir, "settings.json");
		writeFileSync(config, JSON.stringify({ subagents: { sharedTools: [] } }));
		const log = join(dir, "requests.jsonl");
		vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
		vi.stubEnv("PI_OFFLINE", "1");
		vi.stubEnv("PI_TASKFORCE_CONFIG", config);
		vi.stubEnv("ASK_PROBE_LOG", log);
		vi.stubEnv("ASK_PROBE_AUTO", "0");
		process.argv[1] = execFileSync("which", ["pi"], { encoding: "utf8" }).trim();
		const warnings: string[] = [];
		const { supervisor: sup, child } = supervisor((message) => warnings.push(message));
		try {
			const { run } = await sup.spawn({ definition: definitionWith(identity), args: {}, goal: "Go.", controls: { fork: false } }, child);
			const outcome = await run.waitForEnd();
			expect(outcome.failed, outcome.errorOutput ?? outcome.reason ?? "").toBe(false);
		} finally { sup.cleanUp(); }
		const request = JSON.parse(readFileSync(log, "utf8").split("\n")[0]!);
		const prompt = request.messages.find((message: any) => message.role === "system").content as string;
		expect(prompt).toContain("APPENDED TEXT");
		return { prompt, warnings };
	}

	it.each([
		["its own identity", "identity: Me.", /^Me\.\n\n<tools>\n/],
		["its own empty identity", 'identity: ""', /^<tools>\n/],
		["the profile's identity", "", /^You are the profile\.\n\nSecond paragraph\.\n\n<tools>\n/],
	])("opens with %s and keeps the other sections", async (_name, identity, opening) => {
		useProfile(profile);
		const { prompt, warnings } = await childPrompt(identity);
		expect(prompt).toMatch(opening);
		expect(prompt).not.toContain(NATIVE_OPENING);
		expect(prompt).toContain("<rules>\n");
		expect(warnings).toEqual([]);
	}, 30_000);

	it("keeps pi's opening without any identity", async () => {
		// Inherited from a shell, and not this root's own.
		vi.stubEnv(ENV_IDENTITY_FILE, profile);
		const { prompt, warnings } = await childPrompt("");
		expect(prompt.startsWith(`${NATIVE_OPENING}\n\n<tools>\n`)).toBe(true);
		expect(warnings).toEqual([]);
	}, 30_000);

	it("keeps a SYSTEM.md whole and tells the parent", async () => {
		const { prompt, warnings } = await childPrompt("identity: Me.", "My own first paragraph.\n\nMy second.");
		expect(prompt.startsWith("My own first paragraph.\n\nMy second.\n\n")).toBe(true);
		expect(prompt).not.toContain("Me.");
		expect(warnings).toEqual([expect.stringContaining(`${IDENTITY_WARNING_PREFIX}subagent \`scout\``)]);
	}, 30_000);

	it("tells the parent about an unreadable profile", async () => {
		useProfile(join(dir, "missing.md"));
		const { prompt, warnings } = await childPrompt("");
		expect(prompt.startsWith(NATIVE_OPENING)).toBe(true);
		expect(warnings).toEqual([expect.stringContaining("missing.md")]);
	}, 30_000);
});
