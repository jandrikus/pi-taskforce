import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";

import { ChildRecords } from "../extensions/agents/records.js";
import { Supervisor, type SupervisorContext } from "../extensions/agents/supervisor.js";
import { AskBroker } from "../extensions/ask/broker.js";
import { ANSWER_ENTRY, DONE_ENTRY, PENDING_ENTRY, SUBMIT_ENTRY } from "../extensions/ask/journal.js";
import { ASK_CLOSE, ASK_OPEN, type RemoteAsk } from "../extensions/ask/remote.js";
import { validateAsk } from "../extensions/ask/schema.js";
import {
	FRONTEND_REGISTER,
	FRONTEND_REGISTERED,
	FRONTEND_TRANSCRIPT_REQUEST,
	FRONTEND_TRANSCRIPT_RESPONSE,
	FRONTEND_UNREGISTER,
	FRONTEND_VERSION,
	FRONTEND_WITHDRAW,
	TRANSCRIPT_MAX_BYTES,
	TRANSCRIPT_MAX_FILE_BYTES,
	TRANSCRIPT_MAX_ROWS,
	TRANSCRIPT_MAX_ROW_CHARS,
	type TranscriptResponse,
} from "../extensions/frontend/contract.js";
import { FrontendFeature } from "../extensions/frontend/feature.js";
import { FrontendHost } from "../extensions/frontend/host.js";
import type { Taskforce } from "../extensions/runtime.js";

function askOf(questions: unknown) {
	const checked = validateAsk(null, questions);
	if (!checked.ok) throw new Error(checked.message);
	return checked.ask;
}

const ask = askOf([
	{
		id: "db",
		prompt: "Which database?",
		options: [
			{ value: "pg", label: "PostgreSQL" },
			{ value: "lite", label: "SQLite" },
		],
	},
]);

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "taskforce-frontend-"));
	dirs.push(dir);
	return dir;
}

function bus() {
	const listeners = new Map<string, Set<(data: unknown) => void>>();
	const sent: Array<{ channel: string; data: any }> = [];
	const events = {
		on(channel: string, listener: (data: unknown) => void) {
			const set = listeners.get(channel) ?? new Set();
			set.add(listener);
			listeners.set(channel, set);
			return () => set.delete(listener);
		},
		emit(channel: string, data: unknown) {
			sent.push({ channel, data });
			for (const listener of [...(listeners.get(channel) ?? [])]) listener(data);
		},
	};
	return { events, sent, send: events.emit };
}

function tick(ms = 0): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor<T>(check: () => T | null | undefined, timeout = 2_000): Promise<T> {
	const started = Date.now();
	for (;;) {
		const value = check();
		if (value) return value;
		if (Date.now() - started > timeout) throw new Error("timed out");
		await tick(10);
	}
}

const sessionId = "session-1";

function brokerHarness(options: { ui: { select: (...args: any[]) => Promise<string | undefined>; input: (...args: any[]) => Promise<string | undefined> } }) {
	const { events, sent, send } = bus();
	const entries: Array<{ type: string; data: any }> = [];
	const pi = {
		events,
		appendEntry: (type: string, data?: unknown) => entries.push({ type, data: data as never }),
		sendMessage: (message: any) => entries.push({ type: message.customType, data: message.details }),
	};
	const children = new ChildRecords(() => {});
	const tf = {
		self: { uuid: sessionId, type: "root" },
		isRoot: true,
		asksUserDirectly: true,
		depth: 0,
		settings: { ask: { notify: false } },
		children,
	} as unknown as Taskforce;
	const host = new FrontendHost(pi as never);
	const broker = new AskBroker(pi as never, tf, { wake: () => {}, onChange: () => {} }, host);
	host.start();
	host.bind(sessionId);
	const ctx = {
		hasUI: true,
		mode: "rpc",
		ui: options.ui,
		sessionManager: { getSessionId: () => sessionId, getBranch: () => [] },
		isIdle: () => true,
		hasPendingMessages: () => false,
	};
	broker.useContext(ctx as never);
	return { broker, host, ctx, entries, sent, send };
}

function register(send: (channel: string, data: unknown) => void, frontendId = "rune-1", capabilities = ["ask", "transcript"]) {
	send(FRONTEND_REGISTER, { v: FRONTEND_VERSION, frontendId, sessionId, capabilities });
}

/** One persisted pending ask on this session's active branch, restored in RPC mode. */
function recoveredHarness(options: { submitted?: boolean; deferMessages?: boolean } = {}) {
	const { events, sent, send } = bus();
	const manager = SessionManager.inMemory(tempDir(), { id: sessionId });
	manager.appendMessage({ role: "user", content: "Start the recovered task.", timestamp: Date.now() } as never);
	manager.appendMessage({
		role: "assistant",
		content: [
			{
				type: "toolCall",
				id: "call-recovered",
				name: "ask",
				arguments: { context: "Recovered", questions: ask.questions },
			},
		],
		api: "probe-api",
		provider: "synthetic",
		model: "fake-1",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "toolUse",
		timestamp: Date.now(),
	} as never);
	const assistantEntryId = manager.getBranch().at(-1)?.id ?? null;
	manager.appendCustomEntry(PENDING_ENTRY, {
		v: 2,
		id: "ask-recovered",
		sessionId,
		createdAt: Date.now(),
		ask,
		from: { agentId: sessionId, agentType: "root", depth: 0 },
		via: [],
		attribution: null,
		toolCallId: "call-recovered",
		assistantEntryId,
	});
	if (options.submitted) {
		manager.appendCustomEntry(SUBMIT_ENTRY, {
			v: 2,
			id: "ask-recovered",
			at: Date.now(),
			by: "remote",
			sessionId,
			submitId: "saved-submit",
			result: {
				outcome: "answered",
				answers: [{ id: "db", values: ["pg"], labels: ["PostgreSQL"], typed: false, note: null, omitted: false }],
			},
		});
	}

	const entries: Array<{ type: string; data: any }> = [];
	const pi = {
		events,
		appendEntry: (type: string, data?: unknown) => {
			entries.push({ type, data: data as never });
			manager.appendCustomEntry(type, data);
		},
		sendMessage: (message: any) => {
			entries.push({ type: message.customType, data: message.details });
			if (!options.deferMessages) {
				manager.appendCustomMessageEntry(message.customType, message.content, message.display ?? true, message.details);
			}
		},
	};
	const tf = {
		self: { uuid: sessionId, type: "root" },
		isRoot: true,
		asksUserDirectly: true,
		depth: 0,
		settings: { ask: { notify: false } },
		children: new ChildRecords(() => {}),
	} as unknown as Taskforce;
	const host = new FrontendHost(pi as never);
	const broker = new AskBroker(pi as never, tf, { wake: () => {}, onChange: () => {} }, host);
	host.start();
	host.bind(sessionId);
	let currentSession: string | null = sessionId;
	const ctx = {
		hasUI: true,
		mode: "rpc",
		ui: { select: async () => undefined, input: async () => undefined },
		sessionManager: { getSessionId: () => currentSession, getBranch: () => manager.getBranch() },
		isIdle: () => true,
		hasPendingMessages: () => false,
	};
	broker.useContext(ctx as never);
	const recovered = broker.restore(ctx as never);
	return {
		broker,
		sent,
		send,
		entries,
		recovered,
		branch: () => manager.getBranch(),
		setSession: (id: string | null) => {
			currentSession = id;
		},
	};
}

describe("§16 frontend registration is negotiated and session scoped", () => {
	it("acks when the producer bound first, and when the adapter registered first", () => {
		{
			const { events, sent } = bus();
			const host = new FrontendHost({ events } as never);
			host.start();
			host.bind(sessionId);
			register(events.emit);
			expect(sent.filter((event) => event.channel === FRONTEND_REGISTERED)).toEqual([
				{ channel: FRONTEND_REGISTERED, data: { v: 1, frontendId: "rune-1", sessionId, capabilities: ["ask", "transcript"] } },
			]);
		}
		{
			const { events, sent } = bus();
			const host = new FrontendHost({ events } as never);
			host.start();
			register(events.emit);
			expect(sent.some((event) => event.channel === FRONTEND_REGISTERED)).toBe(false);
			host.bind(sessionId);
			expect(sent.filter((event) => event.channel === FRONTEND_REGISTERED)).toHaveLength(1);
		}
	});

	it("ignores another session, an older version, and drops unknown capabilities from the ack", () => {
		const { events, sent } = bus();
		const host = new FrontendHost({ events } as never);
		host.start();
		host.bind(sessionId);
		events.emit(FRONTEND_REGISTER, { v: 1, frontendId: "foreign", sessionId: "other", capabilities: ["ask"] });
		events.emit(FRONTEND_REGISTER, { v: 2, frontendId: "old", sessionId, capabilities: ["ask"] });
		events.emit(FRONTEND_REGISTER, { v: 1, frontendId: "rune-2", sessionId, capabilities: ["ask", "unknown", "tell"] });
		expect(host.allows(sessionId, "ask")).toBe(true);
		expect(host.allows(sessionId, "transcript")).toBe(false);
		expect(sent.filter((event) => event.channel === FRONTEND_REGISTERED)).toEqual([
			{ channel: FRONTEND_REGISTERED, data: { v: 1, frontendId: "rune-2", sessionId, capabilities: ["ask"] } },
		]);
	});

	it("lets an old unregister revoke nothing after a replacement", () => {
		const { events } = bus();
		const host = new FrontendHost({ events } as never);
		host.start();
		host.bind(sessionId);
		register(events.emit, "rune-1");
		register(events.emit, "rune-2");
		events.emit(FRONTEND_UNREGISTER, { v: 1, frontendId: "rune-1", sessionId });
		expect(host.currentFor(sessionId)?.frontendId).toBe("rune-2");
		events.emit(FRONTEND_UNREGISTER, { v: 1, frontendId: "rune-2", sessionId });
		expect(host.currentFor(sessionId)).toBeNull();
	});
});

describe("§16 the real broker over its RPC path", () => {
	it("publishes one grouped ask and no sequential dialogs once registered", async () => {
		let dialogs = 0;
		const h = brokerHarness({
			ui: {
				select: async () => {
					dialogs++;
					return undefined;
				},
				input: async () => {
					dialogs++;
					return undefined;
				},
			},
		});
		register(h.send);
		const pending = h.broker.ask(ask, h.ctx as never);
		const open = await waitFor(() => h.sent.find((event) => event.channel === ASK_OPEN)?.data as RemoteAsk | undefined);
		expect(open.ask.questions[0]!.id).toBe("db");
		const reply = open.answer({ outcome: "answered", answers: [{ id: "db", values: ["lite"] }] });
		expect(reply).toMatchObject({ pending: { state: "dispatched", retry: false } });
		const outcome = await pending;
		expect(outcome.result.answers[0]!.labels).toEqual(["SQLite"]);
		expect(dialogs).toBe(0);
		expect(h.entries.filter((entry) => entry.type === SUBMIT_ENTRY)).toHaveLength(1);
		expect(h.entries.filter((entry) => entry.type === ANSWER_ENTRY)).toHaveLength(1);
		expect(h.entries.filter((entry) => entry.type === DONE_ENTRY)).toHaveLength(1);
		expect(h.sent.filter((event) => event.channel === ASK_CLOSE).map((event) => event.data)).toEqual([
			{ id: open.id, outcome: "answered", by: "remote" },
		]);
		expect(open.answer({ outcome: "cancelled" })).toBe("This ask was already answered.");
	});

	it("refuses an invalid answer without settling, then accepts a real one", async () => {
		const h = brokerHarness({ ui: { select: async () => undefined, input: async () => undefined } });
		register(h.send);
		const pending = h.broker.ask(ask, h.ctx as never);
		const open = await waitFor(() => h.sent.find((event) => event.channel === ASK_OPEN)?.data as RemoteAsk | undefined);
		expect(open.answer({ outcome: "answered", answers: [{ id: "nope", values: ["x"] }] })).toMatch(/no question/);
		expect(h.sent.filter((event) => event.channel === ASK_CLOSE)).toHaveLength(0);
		expect(open.answer({ outcome: "cancelled" })).toBeNull();
		expect((await pending).result.outcome).toBe("cancelled");
	});

	it("withdraws nonterminally and re-routes the same pending ask once when the adapter reloads", async () => {
		const dialogs: string[] = [];
		const h = brokerHarness({
			ui: {
				select: async (_title: string, options: string[]) => {
					dialogs.push(options.join("|"));
					return "PostgreSQL";
				},
				input: async () => undefined,
			},
		});
		register(h.send);
		const pending = h.broker.ask(ask, h.ctx as never);
		const open = await waitFor(() => h.sent.find((event) => event.channel === ASK_OPEN)?.data as RemoteAsk | undefined);
		h.send(FRONTEND_UNREGISTER, { v: 1, frontendId: "rune-1", sessionId, reason: "reload" });
		const outcome = await pending;
		expect(outcome.result.answers[0]!.labels).toEqual(["PostgreSQL"]);
		expect(dialogs).toHaveLength(1);
		expect(h.sent.filter((event) => event.channel === FRONTEND_WITHDRAW).map((event) => event.data)).toEqual([
			{ v: 1, frontendId: "rune-1", sessionId, askIds: [open.id] },
		]);
		// The withdrawal is not a false terminal outcome.
		expect(h.sent.filter((event) => event.channel === ASK_CLOSE && event.data.outcome === "cancelled")).toHaveLength(0);
		expect(h.entries.filter((entry) => entry.type === DONE_ENTRY)).toHaveLength(1);
	});

	it("re-publishes the same ask to a replacement, and the old callback cannot settle it", async () => {
		const h = brokerHarness({ ui: { select: async () => undefined, input: async () => undefined } });
		register(h.send, "rune-1");
		const pending = h.broker.ask(ask, h.ctx as never);
		const first = await waitFor(() => h.sent.find((event) => event.channel === ASK_OPEN)?.data as RemoteAsk | undefined);
		register(h.send, "rune-2");
		const opens = h.sent.filter((event) => event.channel === ASK_OPEN);
		expect(opens).toHaveLength(2);
		const second = opens[1]!.data as RemoteAsk;
		expect(second.id).toBe(first.id);
		expect(first.answer({ outcome: "cancelled" })).toMatch(/no longer attached/);
		expect(h.entries.filter((entry) => entry.type === DONE_ENTRY)).toHaveLength(0);
		expect(second.answer({ outcome: "cancelled" })).toBeNull();
		expect((await pending).result.outcome).toBe("cancelled");
		expect(h.entries.filter((entry) => entry.type === DONE_ENTRY)).toHaveLength(1);
		expect(h.sent.filter((event) => event.channel === ASK_CLOSE)).toHaveLength(1);
	});

	it("does not start dialogs on shutdown and lets cancelAll settle once", async () => {
		let dialogs = 0;
		const h = brokerHarness({
			ui: {
				select: async () => {
					dialogs++;
					return undefined;
				},
				input: async () => {
					dialogs++;
					return undefined;
				},
			},
		});
		register(h.send);
		const pending = h.broker.ask(ask, h.ctx as never);
		const open = await waitFor(() => h.sent.find((event) => event.channel === ASK_OPEN)?.data as RemoteAsk | undefined);
		h.send(FRONTEND_UNREGISTER, { v: 1, frontendId: "rune-1", sessionId, reason: "shutdown" });
		await tick(10);
		expect(dialogs).toBe(0);
		h.broker.beginShutdown();
		h.host.dispose();
		h.broker.cancelAll("the session is gone");
		const outcome = await pending;
		expect(outcome.result.outcome).toBe("cancelled");
		expect(dialogs).toBe(0);
		// The adapter already took the card down nonterminally; shutdown does not
		// send a false terminal close behind it.
		expect(h.sent.filter((event) => event.channel === ASK_CLOSE)).toHaveLength(0);
		expect(h.sent.filter((event) => event.channel === FRONTEND_WITHDRAW)).toHaveLength(1);
		expect(open.answer({ outcome: "cancelled" })).toBe("This ask was already answered.");
	});

	it("suspends a grouped ask on session loss so the pending entry can be recovered", async () => {
		const h = brokerHarness({ ui: { select: async () => undefined, input: async () => undefined } });
		register(h.send);
		const pending = h.broker.ask(ask, h.ctx as never);
		await waitFor(() => h.sent.find((event) => event.channel === ASK_OPEN));
		h.broker.beginShutdown();
		h.host.dispose();
		const outcome = await pending;
		expect(outcome.result.outcome).toBe("cancelled");
		expect(h.entries.filter((entry) => entry.type === PENDING_ENTRY)).toHaveLength(1);
		expect(h.entries.filter((entry) => entry.type === SUBMIT_ENTRY)).toHaveLength(0);
		expect(h.entries.filter((entry) => entry.type === DONE_ENTRY)).toHaveLength(0);
	});

	it("offers a restored question to an adapter that registers after recovery, only once", async () => {
		const h = recoveredHarness();
		expect(h.recovered).toBe(1);
		// The generic phone publication happens before any adapter is registered.
		expect(h.sent.filter((event) => event.channel === ASK_OPEN)).toHaveLength(1);

		register(h.send, "rune-1");
		const opens = h.sent.filter((event) => event.channel === ASK_OPEN);
		expect(opens).toHaveLength(2);
		const first = opens.at(-1)!.data as RemoteAsk;
		expect(first.id).toBe("ask-recovered");
		expect(first.status).toBeNull();

		// A re-register from the same instance must not duplicate the card.
		register(h.send, "rune-1");
		expect(h.sent.filter((event) => event.channel === ASK_OPEN)).toHaveLength(2);

		const reply = first.answer({ outcome: "answered", answers: [{ id: "db", values: ["lite"] }] });
		expect(reply).toMatchObject({ pending: { state: "dispatched", retry: false } });
		expect(h.entries.filter((entry) => entry.type === SUBMIT_ENTRY)).toHaveLength(1);
		expect(h.entries.filter((entry) => entry.type === ANSWER_ENTRY)).toHaveLength(1);
		expect(h.entries.filter((entry) => entry.type === DONE_ENTRY)).toHaveLength(1);
		expect(h.sent.filter((event) => event.channel === ASK_CLOSE).map((event) => event.data)).toEqual([
			{ id: "ask-recovered", outcome: "answered", by: "remote" },
		]);
		// A repeated answer after settlement is only a status check; it must not
		// write a second canonical answer or a second done marker.
		expect(first.answer({ outcome: "cancelled" })).toMatchObject({ pending: { state: "dispatched" } });
		expect(h.entries.filter((entry) => entry.type === ANSWER_ENTRY)).toHaveLength(1);
		expect(h.entries.filter((entry) => entry.type === DONE_ENTRY)).toHaveLength(1);
	});

	it("replaces a recovered card without letting the old callback settle it", async () => {
		const h = recoveredHarness();
		register(h.send, "rune-1");
		const first = (await waitFor(() => {
			const opens = h.sent.filter((event) => event.channel === ASK_OPEN);
			return opens.length >= 2 ? opens : undefined;
		})).at(-1)!.data as RemoteAsk;
		register(h.send, "rune-2");
		const opens = h.sent.filter((event) => event.channel === ASK_OPEN);
		expect(opens).toHaveLength(3);
		const second = opens.at(-1)!.data as RemoteAsk;
		expect(second.id).toBe(first.id);
		expect(h.sent.filter((event) => event.channel === FRONTEND_WITHDRAW).map((event) => event.data)).toEqual([
			{ v: 1, frontendId: "rune-1", sessionId, askIds: ["ask-recovered"] },
		]);
		expect(first.answer({ outcome: "cancelled" })).toMatch(/no longer attached/);
		expect(h.entries.filter((entry) => entry.type === DONE_ENTRY)).toHaveLength(0);
		expect(second.answer({ outcome: "cancelled" })).toMatchObject({ pending: { state: "dispatched" } });
		expect(h.entries.filter((entry) => entry.type === DONE_ENTRY)).toHaveLength(1);
		expect(h.sent.filter((event) => event.channel === ASK_CLOSE)).toHaveLength(1);
	});

	it("re-offers a saved recovered answer with its retry state", async () => {
		const h = recoveredHarness({ submitted: true, deferMessages: true });
		register(h.send, "rune-1");
		const open = (await waitFor(() => {
			const opens = h.sent.filter((event) => event.channel === ASK_OPEN);
			return opens.length >= 2 ? opens : undefined;
		})).at(-1)!.data as RemoteAsk;
		expect(open.status).toMatchObject({ state: "saved", retry: false });

		const reply = open.answer({ outcome: "answered", answers: [{ id: "db", values: ["pg"] }] });
		expect(reply).toMatchObject({ pending: { state: "saved", retry: false } });
		expect(h.branch().filter((entry: any) => entry.type === "custom" && entry.customType === SUBMIT_ENTRY)).toHaveLength(1);
		expect(h.entries.filter((entry) => entry.type === DONE_ENTRY)).toHaveLength(0);
	});

	it("refuses a recovered answer once its session is no longer current", async () => {
		const h = recoveredHarness();
		register(h.send, "rune-1");
		const open = (await waitFor(() => {
			const opens = h.sent.filter((event) => event.channel === ASK_OPEN);
			return opens.length >= 2 ? opens : undefined;
		})).at(-1)!.data as RemoteAsk;
		h.setSession("another-session");
		expect(open.answer({ outcome: "cancelled" })).toMatch(/no longer waiting on this branch/);
		expect(h.entries.filter((entry) => entry.type === DONE_ENTRY)).toHaveLength(0);
	});

	it("keeps the old RPC dialogs when no frontend ever registers", async () => {
		const dialogs: string[] = [];
		const h = brokerHarness({
			ui: {
				select: async (_title: string, options: string[]) => {
					dialogs.push(options.join("|"));
					return "SQLite";
				},
				input: async () => undefined,
			},
		});
		const pending = h.broker.ask(ask, h.ctx as never);
		expect((await pending).result.answers[0]!.labels).toEqual(["SQLite"]);
		expect(dialogs).toHaveLength(1);
		expect(h.sent.filter((event) => event.channel === ASK_OPEN)).toHaveLength(0);
	});
});

describe("§16 child transcripts are parent-owned, validated and bounded", () => {
	function transcriptHarness() {
		const work = tempDir();
		const sessions = join(work, "sessions");
		const rootCwd = join(work, "root");
		mkdirSync(rootCwd, { recursive: true });
		const root = SessionManager.create(rootCwd, sessions, { id: "root-session" });
		root.appendMessage({ role: "user", content: "Root task", timestamp: Date.now() } as never);
		const rootFile = root.getSessionFile()!;
		const childDir = join(dirname(rootFile), "subagents", basename(rootFile, ".jsonl"));
		mkdirSync(childDir, { recursive: true });

		const childManager = SessionManager.create(join(work, "child"), join(work, "child-sessions"), { id: "agent-1" });
		childManager.appendMessage({ role: "user", content: "Do the task.", timestamp: Date.now() } as never);
		childManager.appendMessage({
			role: "assistant",
			content: [
				{ type: "toolCall", id: "t1", name: "read", arguments: {} },
				{ type: "text", text: "Done." },
			],
			api: "probe",
			provider: "synthetic",
			model: "fake",
			usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "stop",
			timestamp: Date.now(),
		} as never);
		const childFile = childManager.getSessionFile()!;
		const target = join(childDir, "agent-1.jsonl");
		copyFileSync(childFile, target);

		const children = new ChildRecords(() => {});
		const supervisor = new Supervisor(
			supervisorContext({ sessionFile: rootFile, self: rootRecord("root-session", rootFile) }),
			{ registerChild: () => {}, recordSessionFile: () => {}, recordFailed: () => {}, onAsk: () => {}, onRunEnd: () => {}, onUpdate: () => {}, hasChildren: () => false },
		);
		children.add({ uuid: "agent-1", parentUuid: "root-session", type: "worker", failed: false, sessionFile: target, spawnedAt: 1, depth: 2, forked: false });
		const tf = {
			isRoot: true,
			self: rootRecord("root-session", rootFile),
			children,
			supervisor,
		} as unknown as Taskforce;
		const { events, sent, send } = bus();
		const host = new FrontendHost({ events } as never);
		const feature = new FrontendFeature({ tf, host });
		host.start();
		host.bind("root-session");
		feature.start({ events } as never);
		feature.bind({ sessionManager: { getSessionId: () => "root-session" } } as never);
		send(FRONTEND_REGISTER, { v: FRONTEND_VERSION, frontendId: "rune-1", sessionId: "root-session", capabilities: ["ask", "transcript"] });
		return { sent, send, children, work, rootFile, childDir };
	}

	it("returns only the child's active-branch rows and never a path", async () => {
		const h = transcriptHarness();
		h.send(FRONTEND_TRANSCRIPT_REQUEST, {
			v: 1,
			frontendId: "rune-1",
			sessionId: "root-session",
			requestId: "r1",
			agentId: "agent-1",
		});
		const response = await waitFor(
			() => h.sent.find((event) => event.channel === FRONTEND_TRANSCRIPT_RESPONSE)?.data as TranscriptResponse | undefined,
		);
		expect(response.ok).toBe(true);
		if (!response.ok) return;
		expect(response.rows).toEqual([
			{ role: "user", text: "Do the task." },
			{ role: "assistant", name: "read", text: "" },
			{ role: "assistant", text: "Done." },
		]);
		expect(response.truncated).toBe(false);
		expect(JSON.stringify(response)).not.toContain(h.work);
	});

	it("ignores a stale frontend instance and a request for another session", async () => {
		const h = transcriptHarness();
		h.send(FRONTEND_TRANSCRIPT_REQUEST, { v: 1, frontendId: "old", sessionId: "root-session", requestId: "old", agentId: "agent-1" });
		h.send(FRONTEND_TRANSCRIPT_REQUEST, { v: 1, frontendId: "rune-1", sessionId: "other", requestId: "foreign", agentId: "agent-1" });
		await tick(20);
		expect(h.sent.filter((event) => event.channel === FRONTEND_TRANSCRIPT_RESPONSE)).toHaveLength(0);
	});

	it("refuses an agent this session does not own and a file outside its folder", async () => {
		const h = transcriptHarness();
		h.children.add({ uuid: "other-parent", parentUuid: "someone-else", type: "worker", failed: false, sessionFile: null, spawnedAt: 2, depth: 2, forked: false });
		const outside = join(h.work, "outside.jsonl");
		writeFileSync(outside, readFileSync(join(h.childDir, "agent-1.jsonl")));
		h.children.add({ uuid: "outside", parentUuid: "root-session", type: "worker", failed: false, sessionFile: outside, spawnedAt: 3, depth: 2, forked: false });
		for (const agentId of ["unknown", "other-parent", "outside"]) {
			h.send(FRONTEND_TRANSCRIPT_REQUEST, { v: 1, frontendId: "rune-1", sessionId: "root-session", requestId: agentId, agentId });
			const response = await waitFor(
				() =>
					h.sent
						.filter((event) => event.channel === FRONTEND_TRANSCRIPT_RESPONSE)
						.map((event) => event.data as TranscriptResponse)
						.find((data) => data.requestId === agentId),
			);
			expect(response.ok).toBe(false);
			expect(JSON.stringify(response)).not.toContain(h.work);
		}
	});

	it("keeps the newest rows, in order, under the row and byte bounds", async () => {
		const h = transcriptHarness();
		const cwd = join(h.work, "big");
		mkdirSync(cwd, { recursive: true });
		const big = SessionManager.create(cwd, join(h.work, "big-sessions"), { id: "agent-big" });
		for (let index = 0; index < TRANSCRIPT_MAX_ROWS + 40; index++) {
			big.appendMessage({ role: "user", content: `message ${index}`, timestamp: Date.now() } as never);
		}
		copyFileSync(big.getSessionFile()!, join(h.childDir, "agent-big.jsonl"));
		h.children.add({ uuid: "agent-big", parentUuid: "root-session", type: "worker", failed: false, sessionFile: join(h.childDir, "agent-big.jsonl"), spawnedAt: 4, depth: 2, forked: false });
		h.send(FRONTEND_TRANSCRIPT_REQUEST, { v: 1, frontendId: "rune-1", sessionId: "root-session", requestId: "big", agentId: "agent-big" });
		const response = await waitFor(
			() =>
				h.sent
					.filter((event) => event.channel === FRONTEND_TRANSCRIPT_RESPONSE)
					.map((event) => event.data as TranscriptResponse)
					.find((data) => data.requestId === "big"),
		);
		expect(response.ok).toBe(true);
		if (!response.ok) return;
		expect(response.truncated).toBe(true);
		expect(response.rows.length).toBeLessThanOrEqual(TRANSCRIPT_MAX_ROWS);
		expect(response.rows.at(-1)!.text).toBe(`message ${TRANSCRIPT_MAX_ROWS + 39}`);
		expect(response.rows[0]!.text).toBe(`message 40`);
		expect(Buffer.byteLength(JSON.stringify(response.rows))).toBeLessThanOrEqual(TRANSCRIPT_MAX_BYTES);
	});
});

describe("§16 the published contract fixture", () => {
	it("names the channels and bounds this producer implements", () => {
		const path = join(dirname(new URL(import.meta.url).pathname), "fixtures", "frontend-contract.v1.json");
		const fixture = JSON.parse(readFileSync(path, "utf8"));
		expect(Object.keys(fixture.channels)).toEqual([
			FRONTEND_REGISTER,
			FRONTEND_REGISTERED,
			FRONTEND_UNREGISTER,
			FRONTEND_WITHDRAW,
			FRONTEND_TRANSCRIPT_REQUEST,
			FRONTEND_TRANSCRIPT_RESPONSE,
		]);
		expect(fixture.channels[FRONTEND_REGISTER].example.capabilities).toEqual(["ask", "transcript"]);
		expect(fixture.bounds).toEqual({
			transcriptFileBytes: TRANSCRIPT_MAX_FILE_BYTES,
			transcriptRows: TRANSCRIPT_MAX_ROWS,
			transcriptRowChars: TRANSCRIPT_MAX_ROW_CHARS,
			transcriptAggregateBytes: TRANSCRIPT_MAX_BYTES,
		});
	});
});

function rootRecord(uuid: string, sessionFile: string) {
	return { uuid, parentUuid: null, type: null, failed: false, sessionFile, spawnedAt: 0, depth: 1, forked: false };
}

function supervisorContext(overrides: Partial<SupervisorContext> = {}): SupervisorContext {
	return {
		cwd: "/tmp",
		self: { uuid: "root", parentUuid: null, type: null, failed: false, sessionFile: null, spawnedAt: 0, depth: 1, forked: false },
		features: { todos: true, subagents: true, ask: true, shells: true },
		maxDepth: 3,
		maxRunning: 8,
		silenceTimeoutMs: 600_000,
		forkPath: true,
		sessionFile: null,
		extensionEntry: "/x/index.ts",
		parentAppendSystemPrompt: null,
		spawnable: null,
		inheritedPrompt: null,
		...overrides,
	};
}
