/**
 * §15. Tool names on a real AgentSession: what reaches the provider, and what a
 * call under each name does. The model is a script; there is no network.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssistantMessageEventStream, getCurrentTools } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ENV } from "../extensions/agents/env.js";
import taskforce from "../extensions/index.js";
import { FACES } from "../extensions/naming/faces.js";
import { addFileOps } from "../extensions/naming/files.js";
import { canonicalName, FAMILIES, familyOf, NAMES, renderNames, withEveryName } from "../extensions/naming/names.js";

const modelOf = (id: string) => ({
	id, name: id, provider: "synthetic", api: "synthetic", reasoning: false, input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100_000, maxTokens: 100,
}) as any;
const CLAUDE = modelOf("claude-opus-5-6");
const GPT = modelOf("gpt-6.3-astra");
const DEEPSEEK = modelOf("deepseek-v4-pro");
const OTHER = modelOf("mimo-v2.5-pro");

type Call = { name: string; arguments: Record<string, unknown> };
type Seen = { system: string; tools: string[]; schemas: Record<string, any> };

let root: string;
const open: any[] = [];
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "taskforce-naming-"));
	process.env[ENV.config] = join(root, "settings.json");
	writeFileSync(process.env[ENV.config]!, "{}");
});
afterEach(async () => {
	for (const session of open.splice(0)) session.dispose();
	delete process.env[ENV.config];
	rmSync(root, { recursive: true, force: true });
});

async function start(model: any, options: { naming?: string; sm?: SessionManager; session?: object; skill?: boolean } = {}) {
	if (options.naming) writeFileSync(process.env[ENV.config]!, JSON.stringify({ tools: { naming: options.naming } }));
	const settingsManager = SettingsManager.inMemory();
	const sessionManager = options.sm ?? SessionManager.inMemory(root);
	const skill = { name: "demo", description: "A demo skill", filePath: join(root, "SKILL.md"), baseDir: root, disableModelInvocation: false, sourceInfo: { path: root, source: "test", scope: "user", origin: "top-level" } };
	const loader = new DefaultResourceLoader({
		cwd: root, agentDir: join(root, "agent"), settingsManager,
		noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true,
		extensionFactories: [taskforce],
		...(options.skill ? { skillsOverride: () => ({ skills: [skill], diagnostics: [] }) } : {}),
	} as any);
	await loader.reload();
	const { session } = await createAgentSession({
		cwd: root, agentDir: join(root, "agent"), settingsManager, resourceLoader: loader, sessionManager, model, ...options.session,
	} as any);
	open.push(session);
	(session as any)._modelRuntime.hasConfiguredAuth = () => true;
	(session as any)._modelRuntime.checkAuth = async () => ({ source: "test" });
	const seen: Seen[] = [];
	const script: Call[][] = [];
	(session as any).agent.streamFunction = (current: any, context: any) => {
		const tools = getCurrentTools(context.messages);
		seen.push({
			system: JSON.stringify(context.messages.filter((m: any) => m.role === "system").map((m: any) => [m.content, m.sections])).replaceAll("\\n", "\n"),
			tools: tools.map((tool) => tool.name),
			schemas: Object.fromEntries(tools.map((tool) => [tool.name, tool.parameters])),
		});
		const calls = script.shift() ?? [];
		const stream = createAssistantMessageEventStream();
		const message = {
			role: "assistant", api: "synthetic", provider: "synthetic", model: current.id, timestamp: Date.now(),
			content: calls.length ? calls.map((call, index) => ({ type: "toolCall", id: `c${seen.length}-${index}`, ...call })) : [{ type: "text", text: "ok" }],
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: calls.length ? "toolUse" : "stop",
		} as any;
		queueMicrotask(() => stream.push({ type: "done", reason: message.stopReason, message }));
		return stream;
	};
	await session.bindExtensions({} as any);
	const run = async (...calls: Call[]) => {
		if (calls.length) script.push(calls);
		await session.prompt("go");
		return session.messages.filter((m: any) => m.role === "toolResult").slice(-calls.length || undefined)
			.map((m: any) => ({ error: m.isError, text: m.content.map((part: any) => part.text ?? "").join("") }));
	};
	return { session, sessionManager, seen, run };
}

const SHARED = ["listSubagents", "messageSubagent", "closeSubagent", "subagent", "ask", "answer_subagent"] as const;
const named = (family: "claude" | "gpt" | "deepseek" | null, tools: readonly string[]) =>
	tools.map((tool) => (family && (NAMES as any)[tool]?.[family]) || tool).sort();

describe("§15 the name table", () => {
	it("traces every name back to one tool", () => {
		for (const [tool, names] of Object.entries(NAMES)) {
			for (const name of Object.values(names)) expect(canonicalName(name)).toBe(tool);
			expect(withEveryName([tool])).toEqual([...new Set([tool, ...Object.values(names)])]);
		}
		expect(canonicalName("bash")).toBe("bash");
	});

	it("knows a family from the model id, whoever serves it", () => {
		const cases: Array<[string, string | null]> = [
			["claude-opus-5-6", "claude"], ["anthropic/claude-fable-5-2", "claude"], ["eu.anthropic.claude-opus-5-5-v1:0", "claude"],
			["gpt-6.3-astra", "gpt"], ["openai/gpt-5.4-mini", "gpt"], ["deepseek-v4-pro", "deepseek"], ["deepseek/deepseek-flash", "deepseek"],
			["mimo-v2.5-pro", null], ["scripted", null],
		];
		for (const [id, family] of cases) expect([id, familyOf({ id })]).toEqual([id, family]);
		expect(familyOf(null)).toBeNull();
	});

	it("leaves ordinary words alone", () => {
		const nameOf = (tool: string) => (NAMES as any)[tool].claude;
		expect(renderNames("Start a subagent. Use ask when you must ask the user; do not ask twice.", "claude", nameOf)).toBe(
			"Start a subagent. Use AskUserQuestion when you must ask the user; do not ask twice.",
		);
	});

	it("covers every tool and family that has a name", () => {
		for (const [tool, names] of Object.entries(NAMES)) expect(Object.keys((FACES as any)[tool])).toEqual(Object.keys(names));
	});
});

describe("§15 what the provider is sent", () => {
	it.each([["claude", CLAUDE], ["gpt", GPT], ["deepseek", DEEPSEEK], [null, OTHER]] as const)("names every tool once for %s", async (family, model) => {
		const { run, seen } = await start(model);
		await run();
		expect([...seen[0]!.tools].sort()).toEqual(named(family, ["read", "bash", "edit", "write", ...SHARED]));
		// No name of another family is left anywhere in the prompt.
		const own = new Set(seen[0]!.tools);
		for (const name of ["listSubagents", "messageSubagent", "closeSubagent", "spawn_agent", "SendMessage", "followup_task", "send_message", "TaskStop"]) {
			if (!own.has(name)) expect(seen[0]!.system).not.toContain(name);
		}
	});

	it("asks pi-claude-code for unprefixed names, unless told otherwise", async () => {
		const key = "PI_CLAUDE_CODE_NATIVE_TOOL_NAMES";
		try {
			for (const [naming, before, after] of [["native", undefined, "1"], ["native", "0", "0"], ["pi", undefined, undefined]] as const) {
				vi.stubEnv(key, before);
				await start(CLAUDE, { naming });
				expect(process.env[key]).toBe(after);
			}
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it("changes nothing when it is switched off", async () => {
		const { run, seen, session } = await start(CLAUDE, { naming: "pi" });
		await run();
		expect([...seen[0]!.tools].sort()).toEqual(named(null, ["read", "bash", "edit", "write", ...SHARED]));
		expect(session.getAllTools().map((tool: any) => tool.name)).not.toContain("Read");
	});

	it("follows a model switch, and a resumed session, without doubles", async () => {
		const { run, seen, session, sessionManager } = await start(CLAUDE);
		await run();
		await session.setModel(GPT);
		await run();
		await session.setModel(DEEPSEEK);
		await run();
		await session.setModel(OTHER);
		await run();
		const all = ["read", "bash", "edit", "write", ...SHARED];
		expect(seen.map((request) => [...request.tools].sort())).toEqual([named("claude", all), named("gpt", all), named("deepseek", all), named(null, all)]);
		expect(seen[2]!.schemas.read.properties).toHaveProperty("file_path");
		expect(seen[3]!.schemas.read.properties).toHaveProperty("path");

		const again = await start(GPT, { sm: sessionManager });
		await again.run();
		expect([...again.seen[0]!.tools].sort()).toEqual(named("gpt", all));
	});

	it("keeps the limits of the session", async () => {
		const excluded = await start(CLAUDE, { session: { excludeTools: ["read", "subagent"] } });
		await excluded.run();
		expect(excluded.seen[0]!.tools).not.toEqual(expect.arrayContaining(["Read"]));
		expect(excluded.seen[0]!.tools).not.toEqual(expect.arrayContaining(["Agent"]));

		const listed = await start(CLAUDE, { session: { tools: ["read", "ask"] } });
		await listed.run();
		expect([...listed.seen[0]!.tools].sort()).toEqual(["ask", "read"]);

		const child = await start(CLAUDE, { session: { tools: withEveryName(["read", "ask"]) } });
		await child.run();
		expect([...child.seen[0]!.tools].sort()).toEqual(["AskUserQuestion", "Read"]);
	});

	it("keeps the skills, and names the tool that loads them", async () => {
		for (const session of [{}, { tools: withEveryName(["read"]) }]) {
			const { run, seen } = await start(CLAUDE, { skill: true, session });
			await run();
			expect(seen[0]!.system.split("<available_skills>")).toHaveLength(2);
			expect(seen[0]!.system).toContain("Use the Read tool to load a skill's file");
		}
	});
});

describe("§15 the file tools", () => {
	for (const [family, model, read, edit, write, line] of [
		["claude", CLAUDE, "Read", "Edit", "Write", (n: number, t: string) => `${n}\t${t}`],
		["deepseek", DEEPSEEK, "read", "edit", "write", (n: number, t: string) => `${n}: ${t}`],
	] as const) {
		it(`writes, reads and edits for ${family}`, async () => {
			const { run } = await start(model);
			const file = join(root, "a.txt");
			await run({ name: write, arguments: { file_path: file, content: "one\ntwo\ntwo\nthree\n" } });
			expect(readFileSync(file, "utf8")).toBe("one\ntwo\ntwo\nthree\n");

			const [all] = await run({ name: read, arguments: { file_path: file } });
			expect(all!.text).toBe(`${[line(1, "one"), line(2, "two"), line(3, "two"), line(4, "three")].join("\n")}\n`);
			const [part] = await run({ name: read, arguments: { file_path: file, offset: 2, limit: 1 } });
			expect(part!.text.split("\n")[0]).toBe(line(2, "two"));
			expect(part!.text).toContain("Use offset=3 to continue");

			const [twice] = await run({ name: edit, arguments: { file_path: file, old_string: "two", new_string: "2" } });
			expect(twice!.error).toBe(true);
			expect(readFileSync(file, "utf8")).toBe("one\ntwo\ntwo\nthree\n");
			const [every] = await run({ name: edit, arguments: { file_path: file, old_string: "two", new_string: "2", replace_all: true } });
			expect(every).toEqual({ error: false, text: `Replaced 2 occurrences in ${file}.` });
			expect(readFileSync(file, "utf8")).toBe("one\n2\n2\nthree\n");
			await run({ name: edit, arguments: { file_path: file, old_string: "one", new_string: "1" } });
			expect(readFileSync(file, "utf8")).toBe("1\n2\n2\nthree\n");
		});
	}

	it("replaces all in a CRLF file and refuses a mixed one", async () => {
		const { run } = await start(CLAUDE);
		const file = join(root, "crlf.txt");
		const call = { name: "Edit", arguments: { file_path: file, old_string: "x", new_string: "y\nz", replace_all: true } };
		writeFileSync(file, "\uFEFFx\r\nmid\r\nx\r\n");
		await run(call);
		expect(readFileSync(file, "utf8")).toBe("\uFEFFy\r\nz\r\nmid\r\ny\r\nz\r\n");
		writeFileSync(file, "x\r\nmid\nx\r\n");
		const [refused] = await run(call);
		expect(refused!.error).toBe(true);
		expect(refused!.text).toContain("mixes line endings");
		expect(readFileSync(file, "utf8")).toBe("x\r\nmid\nx\r\n");
	});
});

describe("§15 compaction", () => {
	it("lists the files the renamed tools touched", () => {
		const call = (name: string, args: object) => ({ role: "assistant", content: [{ type: "toolCall", id: "c", name, arguments: args }] });
		const fileOps = { read: new Set<string>(), written: new Set<string>(), edited: new Set<string>() };
		addFileOps({
			messagesToSummarize: [call("Read", { file_path: "a" }), call("edit", { file_path: "b" }), call("Agent", { prompt: "p" }), { role: "user", content: "x" }],
			turnPrefixMessages: [call("Write", { file_path: "c" }), call("Read", {})],
			fileOps,
		} as never);
		expect(fileOps).toEqual({ read: new Set(["a"]), edited: new Set(["b"]), written: new Set(["c"]) });
	});
});

describe("§15 the arguments the shared tools run with", () => {
	const args = (tool: string, family: (typeof FAMILIES)[number], params: unknown) => (FACES as any)[tool][family].toArgs(params);

	it("maps a spawn", () => {
		expect(args("subagent", "claude", { description: "d", prompt: "p", subagent_type: "scout", isolation: "worktree" })).toEqual({ type: "scout", goal: "p", worktree: true });
		expect(args("subagent", "gpt", { task_name: "d", message: "p", fork_turns: "all" })).toEqual({ goal: "p", fork: true });
		expect(args("subagent", "gpt", { task_name: "d", message: "p" })).toEqual({ goal: "p" });
		expect(args("subagent", "deepseek", { description: "d", prompt: "p", agent_preset: "scout", fork: false })).toEqual({ type: "scout", goal: "p", fork: false });
	});

	it("maps a message and a stop", () => {
		expect(args("messageSubagent", "claude", { to: "u", summary: "s", message: "m" })).toEqual({ subagent: "u", message: "m" });
		expect(args("closeSubagent", "claude", { task_id: "u" })).toEqual({ subagent: "u" });
		expect(args("closeSubagent", "gpt", { target: "u" })).toEqual({ subagent: "u" });
	});

	it("maps questions, also while they are still streaming in", () => {
		const question = { header: "Color", question: "Which?", options: [{ label: "Red", description: "r" }, { label: "Blue" }], multiSelect: true };
		expect(args("ask", "claude", { questions: [question, { header: "Color", question: "Why?" }] })).toEqual({
			questions: [
				{ id: "Color", prompt: "Which?", label: "Color", type: "multiselect", options: [{ value: "Red", label: "Red", description: "r" }, { value: "Blue", label: "Blue" }] },
				{ id: "Q2", prompt: "Why?", label: "Color" },
			],
		});
		for (const family of FAMILIES) {
			for (const face of Object.values(FACES)) {
				const toArgs = (face as any)[family]?.toArgs;
				for (const partial of [undefined, {}, { questions: "[" }, { questions: [undefined] }]) expect(() => toArgs?.(partial)).not.toThrow();
			}
		}
	});
});
