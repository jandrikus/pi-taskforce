/**
 * §15. Tool names on a real AgentSession: what reaches the provider, and what a
 * call under each name does. The model is a script; there is no network.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";

import { ENV } from "../extensions/agents/env.js";
import { FACES } from "../extensions/naming/faces.js";
import { addFileOps } from "../extensions/naming/files.js";
import { canonicalName, FAMILIES, familyOf, hasShellTool, NAMES, renderNames, SHELL_TOOLS, withEveryName } from "../extensions/naming/names.js";
import { type Call, CLAUDE, DEEPSEEK, GPT, GPT_JSON, OTHER, root, start } from "./setup/session.js";

const SHARED = ["listSubagents", "messageSubagent", "closeSubagent", "subagent", "ask", "answer_subagent"] as const;
const named = (family: "claude" | "gpt" | "deepseek" | null, tools: readonly string[]) =>
	[...new Set([...tools, ...(tools.includes("bash") ? SHELL_TOOLS.filter((tool) => hasShellTool(tool, family)) : [])]
		.map((tool) => (family && (NAMES as any)[tool]?.[family]) || tool))].sort();

describe("§15 the name table", () => {
	it("traces every name back to one tool", () => {
		for (const [tool, names] of Object.entries(NAMES)) {
			// Claude stops a shell with the tool that closes a subagent, and GPT writes with the one that edits.
			const shared: Record<string, string> = { TaskStop: "closeSubagent", apply_patch: "edit" };
			for (const name of Object.values(names)) expect(canonicalName(name)).toBe(shared[name] ?? tool);
			expect(withEveryName([tool])).toEqual([...new Set([tool, ...Object.values(names)])].filter((name) => name !== "apply_patch"));
		}
		expect(canonicalName("grep")).toBe("grep");
		expect(withEveryName(["edit", "write"])).toContain("apply_patch");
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
		for (const name of ["listSubagents", "messageSubagent", "closeSubagent", "spawn_agent", "SendMessage", "followup_task", "send_message", "TaskStop", "readShell", "stopShell", "write_stdin", "job_output", "Monitor"]) {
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
		expect(session.getActiveToolNames()).not.toContain("Read");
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

describe("§15 the file tools of GPT", () => {
	const FILES = ["read", "edit", "write", "view_image", "apply_patch"];
	const fileTools = async (model: any, options: Parameters<typeof start>[1] = {}) => {
		const { run, seen } = await start(model, options);
		await run();
		return seen[0]!.tools.filter((name) => FILES.includes(name)).sort();
	};

	it("replaces a tool only where Codex's does the same job", async () => {
		expect(await fileTools(GPT)).toEqual(["apply_patch", "view_image"]);
		expect(await fileTools(GPT_JSON)).toEqual(["edit", "read", "write"]);
		// Without a shell nothing else reads text, and a patch does more than either tool alone.
		expect(await fileTools(GPT, { session: { tools: withEveryName(["read"]) } })).toEqual(["read"]);
		expect(await fileTools(GPT, { session: { tools: withEveryName(["read", "bash", "edit"]) } })).toEqual(["edit", "view_image"]);
		expect(await fileTools(GPT, { session: { excludeTools: ["write"] } })).toEqual(["edit", "view_image"]);
		expect(await fileTools(GPT, { session: { tools: ["read", "bash", "edit", "write"] } })).toEqual(["edit", "read", "write"]);
	});

	it("does not bring an excluded tool back through a resumed session", async () => {
		const first = await start(GPT);
		await first.run();
		const again = await start(GPT, { sm: first.sessionManager, session: { excludeTools: ["write"] } });
		await again.run();
		expect(again.seen[0]!.tools).not.toContain("apply_patch");
		expect(again.seen[0]!.tools).not.toContain("write");
	});

	it("gives a resumed session pi's names once native names are off", async () => {
		const plain = await start(OTHER, { naming: "pi" });
		await plain.run();
		for (const model of [CLAUDE, GPT, DEEPSEEK]) {
			const first = await start(model, { naming: "native" });
			await first.run();
			const again = await start(model, { naming: "pi", sm: first.sessionManager });
			await again.run();
			expect([...again.seen[0]!.tools].sort()).toEqual([...plain.seen[0]!.tools].sort());
			expect(again.seen[0]!.system).not.toMatch(/apply_patch|exec_command|AskUserQuestion/);
		}
	});

	it("gives a fork that may not use Codex's version pi's own tool", async () => {
		const parent = await start(GPT);
		await parent.run();
		expect(parent.seen[0]!.tools).toEqual(expect.arrayContaining(["apply_patch", "view_image"]));
		const fork = async (...tools: string[]) => {
			vi.stubEnv(ENV.agentId, "child");
			vi.stubEnv(ENV.parentId, "root");
			vi.stubEnv(ENV.agentType, "general");
			vi.stubEnv(ENV.depth, "2");
			vi.stubEnv(ENV.forked, "1");
			vi.stubEnv(ENV.tools, JSON.stringify(tools));
			try {
				return await start(GPT, { sm: parent.sessionManager });
			} finally {
				vi.unstubAllEnvs();
			}
		};
		// With all of them it keeps its parent's tools, and so the provider's cache.
		const full = await fork("read", "bash", "edit", "write");
		await full.run();
		expect(full.seen[0]!.tools).toEqual(parent.seen[0]!.tools);
		writeFileSync(join(root, "a.txt"), "one\n");
		const { run, seen } = await fork("read", "edit");
		const [read] = await run({ name: "read", arguments: { path: join(root, "a.txt") } });
		const [edit, write, shell] = await run(
			{ name: "edit", arguments: { path: join(root, "a.txt"), edits: [{ oldText: "one", newText: "two" }] } },
			{ name: "write", arguments: { path: join(root, "b.txt"), content: "no" } },
			{ name: "exec_command", arguments: { cmd: "echo no" } },
		);
		expect(seen[0]!.tools).not.toContain("apply_patch");
		expect(seen[0]!.tools).not.toContain("view_image");
		expect(read).toMatchObject({ error: false });
		expect(read!.text).toContain("one");
		expect(edit).toMatchObject({ error: false });
		expect(write!.text).toContain("is not one of the tools this subagent may call: read, edit.");
		expect(shell!.text).toContain("is not one of the tools this subagent may call");
	});

	it("tells GPT to load skills through its shell", async () => {
		const { run, seen } = await start(GPT, { skill: true });
		await run();
		expect(seen[0]!.system.split("<available_skills>")).toHaveLength(2);
		expect(seen[0]!.system).toContain("Use the exec_command tool to load a skill's file");
	});

	it("patches files, and shows images only", async () => {
		const { run, session } = await start(GPT);
		writeFileSync(join(root, "a.txt"), "one\n");
		const [done] = await run({ name: "apply_patch", arguments: { input: "*** Begin Patch\n*** Update File: a.txt\n@@\n-one\n+1\n*** End Patch\n" } });
		expect(done).toEqual({ error: false, text: "Success. Updated the following files:\nM a.txt" });
		expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("1\n");
		expect((session.messages.findLast((m: any) => m.role === "toolResult") as any).details.files).toMatchObject([{ path: "a.txt", status: "modified" }]);
		const [failed] = await run({ name: "apply_patch", arguments: { input: "*** Begin Patch\n*** Update File: a.txt\n@@\n-one\n+1\n*** End Patch\n" } });
		expect(failed).toEqual({ error: true, text: "apply_patch failed: Failed to find expected lines in a.txt:\none" });

		const [text] = await run({ name: "view_image", arguments: { path: join(root, "a.txt") } });
		expect(text).toEqual({ error: true, text: `${join(root, "a.txt")} is not an image. Read text files with the shell.` });
		writeFileSync(join(root, "a.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"));
		const [image] = await run({ name: "view_image", arguments: { path: join(root, "a.png") } });
		expect(image!.error).toBe(false);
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
			messagesToSummarize: [call("Read", { file_path: "a" }), call("edit", { file_path: "b" }), call("Agent", { prompt: "p" }), call("view_image", { path: "i.png" }), call("apply_patch", { input: "*** Begin Patch\n*** Add File: n\n+x\n*** Update File: o\n*** Move to: m\n*** End Patch" }), { role: "user", content: "x" }],
			turnPrefixMessages: [call("Write", { file_path: "c" }), call("Read", {})],
			fileOps,
		} as never);
		expect(fileOps).toEqual({ read: new Set(["a", "i.png"]), edited: new Set(["b", "m"]), written: new Set(["n", "c"]) });
	});
});

describe("§15 the arguments the shared tools run with", () => {
	const args = (tool: string, family: (typeof FAMILIES)[number], params: unknown) => (FACES as any)[tool][family].toArgs(params);

	it("maps a spawn", () => {
		expect(args("subagent", "claude", { description: "d", prompt: "p", subagent_type: "scout", isolation: "worktree" })).toEqual({ type: "scout", goal: "p", worktree: true });
		expect(args("subagent", "gpt", { task_name: "d", message: "p", fork_turns: "all" })).toEqual({ goal: "p", fork: true });
		expect(args("subagent", "gpt", { task_name: "d", message: "p" })).toEqual({ goal: "p" });
		expect(args("subagent", "claude", { description: "d", prompt: "p", worktree_name: "a" })).toEqual({ goal: "p", worktreeName: "a" });
		expect(args("subagent", "gpt", { task_name: "d", message: "p", worktree_name: "a" })).toEqual({ goal: "p", worktreeName: "a" });
		expect(args("subagent", "deepseek", { description: "d", prompt: "p", worktree_name: "a" })).toEqual({ goal: "p", worktreeName: "a" });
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
