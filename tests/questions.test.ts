/**
 * §14. The question surfaces the user has left after the subagent panel was
 * removed: `/questions` and Alt+Q open an open, recovered or waiting question.
 * A non-forked child's waiting question is the one the status line counts.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { AskBroker } from "../extensions/ask/broker.js";
import type { AskResult } from "../extensions/ask/schema.js";
import extension from "../extensions/index.js";

const dirs: string[] = [];
afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function workspace(): string {
	const dir = mkdtempSync(join(tmpdir(), "taskforce-questions-"));
	dirs.push(dir);
	return dir;
}

function fakePi() {
	const commands = new Map<string, any>();
	const shortcuts = new Map<string, any>();
	const handlers = new Map<string, Array<(event: any, ctx: any) => Promise<void> | void>>();
	const entries: Array<[string, unknown]> = [];
	const bus: Array<[string, unknown]> = [];
	const pi = {
		appendEntry: (type: string, data: unknown) => entries.push([type, data]),
		sendMessage: () => {},
		getActiveTools: () => [],
		getAllTools: () => [],
		setActiveTools: () => {},
		getThinkingLevel: () => "off",
		events: {
			on: () => () => {},
			emit: (channel: string, data: unknown) => bus.push([channel, data]),
		},
		on: (event: string, handler: (event: any, ctx: any) => Promise<void> | void) => {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
		},
		registerCommand: (name: string, command: unknown) => commands.set(name, command),
		registerShortcut: (key: string, shortcut: unknown) => shortcuts.set(key, shortcut),
		registerTool: () => {},
		registerEntryRenderer: () => {},
		registerMessageRenderer: () => {},
	};
	return { pi: pi as never, commands, shortcuts, handlers, entries, bus };
}

function fakeContext(ui: { custom: (...args: any[]) => Promise<any> }) {
	const notices: Array<{ message: string; type: string }> = [];
	const ctx = {
		mode: "tui",
		hasUI: true,
		model: null,
		modelRegistry: null,
		sessionManager: {
			getSessionId: () => "root-session",
			getSessionFile: () => null,
			getBranch: () => [],
			getHeader: () => null,
			getEntries: () => [],
		},
		ui: {
			...ui,
			notify: (message: string, type = "info") => notices.push({ message, type }),
			setStatus: () => {},
			setWidget: () => {},
			confirm: async () => false,
			select: async () => undefined,
			input: async () => undefined,
			setEditorText: () => {},
		},
		shutdown: () => {},
	};
	return { ctx: ctx as never, notices };
}

const asked = {
	context: null,
	questions: [{ id: "q", prompt: "Which target?", type: "text" as const }],
};
const answer: AskResult = {
	outcome: "answered",
	answers: [{ id: "q", values: ["android"], labels: ["android"], typed: true, omitted: false, note: null }],
};

function childAsk(records: Array<AskResult>) {
	return {
		requestId: "r",
		envelope: {
			from: { agentId: "child-1", agentType: "worker", depth: 1 },
			via: [],
			asksUserDirectly: false,
			ask: asked,
		},
		arrivedAt: Date.now(),
		answer: (result: AskResult) => records.push(result),
	};
}

async function start(options: { badYaml?: boolean } = {}) {
	const home = workspace();
	const cwd = workspace();
	vi.stubEnv("HOME", home);
	vi.stubEnv("PI_CODING_AGENT_DIR", join(home, ".pi", "agent"));
	vi.stubEnv("PI_TASKFORCE_AGENT_ID", "");
	if (options.badYaml) {
		mkdirSync(join(home, ".pi", "agents"), { recursive: true });
		writeFileSync(join(home, ".pi", "agents", "broken.yml"), "name: [unclosed\n", "utf8");
	}
	vi.spyOn(process, "cwd").mockReturnValue(cwd);

	const fake = fakePi();
	const useSpy = vi.spyOn(AskBroker.prototype, "useContext");
	extension(fake.pi);

	let finishCustom!: (result: AskResult) => void;
	let customStarted!: () => void;
	const custom = new Promise<void>((resolve) => {
		customStarted = resolve;
	});
	const { ctx, notices } = fakeContext({
		custom: () => new Promise<AskResult>((resolve) => {
			finishCustom = resolve;
			customStarted();
		}),
	});
	const starts = fake.handlers.get("session_start") ?? [];
	expect(starts).toHaveLength(1);
	await starts[0]!({ reason: "startup" }, ctx);
	const broker = useSpy.mock.instances[0] as unknown as AskBroker;

	const child = {
		uuid: "child-1", parentUuid: "root", type: "worker", failed: false, sessionFile: null,
		spawnedAt: Date.now(), depth: 1, forked: false,
	};
	(broker as unknown as { tf: { children: { add(record: unknown): void } } }).tf.children.add(child);

	return { fake, ctx, notices, broker, custom, finish: (result: AskResult) => finishCustom(result) };
}

describe("§14 the remaining question surfaces", () => {
	it("surfaces a skipped agent file with its path and reason at startup", async () => {
		const { notices } = await start({ badYaml: true });
		const warning = notices.find((notice) => notice.message.includes("agent definition files were skipped"));
		expect(warning?.type).toBe("warning");
		expect(warning?.message).toContain(join(process.env.HOME!, ".pi", "agents", "broken.yml"));
		expect(warning?.message).toMatch(/unclosed|flow|YAML|parse/i);
	});

	it("/questions offers a non-forked child's waiting question after open and recovered", async () => {
		const { fake, ctx, broker, custom, finish } = await start();
		const answered: AskResult[] = [];
		broker.onChildAsk("child-1", childAsk(answered) as never);
		expect(broker.waitingQuestions).toHaveLength(1);

		const handling = fake.commands.get("questions")!.handler("", ctx);
		await custom;
		finish(answer);
		await handling;

		expect(answered).toEqual([answer]);
		expect(broker.waitingQuestions).toHaveLength(0);
	});

	it("drops a child's waiting question when its run ends, through the supervisor hook", async () => {
		const { ctx, broker } = await start();
		const answered: AskResult[] = [];
		broker.onChildAsk("child-1", childAsk(answered) as never);
		expect(broker.waitingQuestions).toHaveLength(1);

		const supervisor = (broker as unknown as {
			tf: { supervisor: { hooks: { onRunEnd(agentId: string, outcome: unknown): void } } };
		}).tf.supervisor;
		supervisor.hooks.onRunEnd("child-1", { failed: true, reason: "stopped", result: null, errorOutput: null });

		expect(broker.waitingQuestions).toHaveLength(0);
		expect(answered).toHaveLength(0);
		expect(await broker.showWaiting(ctx)).toBe(false);
	});

	it("Alt+Q offers the same waiting question when nothing else is open", async () => {
		const { fake, ctx, broker, custom, finish } = await start();
		const answered: AskResult[] = [];
		broker.onChildAsk("child-1", childAsk(answered) as never);

		const handling = fake.shortcuts.get("alt+q")!.handler(ctx);
		await custom;
		finish(answer);
		await handling;

		expect(answered).toEqual([answer]);
		expect(broker.waitingQuestions).toHaveLength(0);
		expect(await broker.showWaiting(ctx)).toBe(false);
	});
});
