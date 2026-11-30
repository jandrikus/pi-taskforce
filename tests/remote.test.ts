import { describe, expect, it } from "vitest";

import { AskBroker } from "../extensions/ask/broker.js";
import { ChildRecords } from "../extensions/agents/records.js";
import { DONE_ENTRY, PENDING_ENTRY } from "../extensions/ask/journal.js";
import { ASK_CLOSE, ASK_OPEN, type RemoteAsk, normalizeRemoteAnswer } from "../extensions/ask/remote.js";
import { validateAsk } from "../extensions/ask/schema.js";
import type { AskResult } from "../extensions/ask/schema.js";
import type { Taskforce } from "../extensions/runtime.js";

function askOf(questions: unknown) {
	const checked = validateAsk(null, questions);
	if (!checked.ok) throw new Error(checked.message);
	return checked.ask;
}

const db = {
	id: "db",
	prompt: "Which database?",
	options: [
		{ value: "pg", label: "PostgreSQL" },
		{ value: "lite", label: "SQLite" },
	],
};
const features = {
	id: "features",
	prompt: "Which features?",
	type: "multiselect",
	allowOther: false,
	options: [
		{ value: "auth", label: "Auth" },
		{ value: "billing", label: "Billing" },
	],
};
const ok = { id: "ok", prompt: "Go?", type: "confirm" };
const name = { id: "name", prompt: "Name?" };

describe("§12 a remote answer", () => {
	it("takes labels from the options, not from the sender", () => {
		const result = normalizeRemoteAnswer(askOf([db]), { answers: [{ id: "db", values: ["pg"], labels: ["evil"] }] });
		expect(result).toEqual({
			outcome: "answered",
			answers: [{ id: "db", values: ["pg"], labels: ["PostgreSQL"], typed: false, omitted: false, note: null }],
		});
	});

	it("marks a typed select answer and keeps a note", () => {
		const result = normalizeRemoteAnswer(askOf([db]), { answers: [{ id: "db", values: ["DuckDB"], note: " fast " }] }) as AskResult;
		expect(result.answers[0]).toMatchObject({ values: ["DuckDB"], labels: ["DuckDB"], typed: true, note: "fast" });
	});

	it("orders a multiselect as the options are listed and refuses typed values without allowOther", () => {
		const ask = askOf([features]);
		const result = normalizeRemoteAnswer(ask, { answers: [{ id: "features", values: ["billing", "auth"] }] }) as AskResult;
		expect(result.answers[0]!.values).toEqual(["auth", "billing"]);
		expect(normalizeRemoteAnswer(ask, { answers: [{ id: "features", values: ["x"] }] })).toMatch(/not an option/);
	});

	it("reads a missing or empty answer as omitted, and refuses unknown ids", () => {
		const ask = askOf([db, name]);
		const result = normalizeRemoteAnswer(ask, { answers: [{ id: "name", values: [" "] }] }) as AskResult;
		expect(result.answers.map((a) => a.omitted)).toEqual([true, true]);
		expect(normalizeRemoteAnswer(ask, { answers: [{ id: "nope", values: ["x"] }] })).toMatch(/no question/);
	});

	it("accepts only yes or no on a confirm, and passes a cancel through", () => {
		const ask = askOf([ok]);
		expect(normalizeRemoteAnswer(ask, { answers: [{ id: "ok", values: ["maybe"] }] })).toMatch(/yes or no/);
		expect(normalizeRemoteAnswer(ask, { outcome: "cancelled" })).toEqual({ outcome: "cancelled", answers: [] });
	});
});

describe("§12 the broker publishes the ask it shows", () => {
	function setup() {
		const bus: Array<{ channel: string; data: any }> = [];
		const entries: Array<{ type: string; data: any }> = [];
		const pi = {
			appendEntry: (type: string, data: unknown) => entries.push({ type, data: data as never }),
			sendMessage: (message: any) => entries.push({ type: message.customType, data: message.details }),
			events: { emit: (channel: string, data: unknown) => bus.push({ channel, data }) },
		};
		const children = new ChildRecords(() => {});
		const tf = {
			self: { uuid: "root" },
			isRoot: true,
			asksUserDirectly: true,
			depth: 0,
			settings: { ask: { notify: false } },
			children,
		} as unknown as Taskforce;
		const broker = new AskBroker(pi as never, tf, { wake: () => {}, onChange: () => {} });
		let terminalDone: ((r: AskResult) => void) | null = null;
		let component: { handleInput?: (data: string) => void } | null = null;
		const handle = {
			hidden: false,
			focused: false,
			setHidden(value: boolean) {
				this.hidden = value;
			},
			focus() {
				this.focused = true;
			},
		};
		const ctx = {
			hasUI: true,
			mode: "tui",
			ui: {
				custom: (factory: any, options: any) =>
					new Promise<AskResult>((resolve) => {
						terminalDone = resolve;
						component = factory(
							{ terminal: { write: () => {}, rows: 40 }, requestRender: () => {} },
							{ fg: (_: string, t: string) => t, bg: (_: string, t: string) => t, bold: (t: string) => t },
							{},
							resolve,
						);
						options?.onHandle?.(handle);
					}),
			},
		};
		return { bus, entries, broker, ctx, handle, tf, component: () => component!, terminal: () => terminalDone! };
	}

	it("lets a remote answer close the overlay, once", async () => {
		const { bus, broker, ctx } = setup();
		const pending = broker.ask(askOf([db]), ctx as never);
		await new Promise((r) => setTimeout(r, 0));
		const open = bus.find((e) => e.channel === ASK_OPEN)!.data as RemoteAsk;
		expect(open.ask.questions[0]!.id).toBe("db");
		const reply = open.answer({ answers: [{ id: "db", values: ["lite"] }] });
		expect(typeof reply).toBe("object");
		expect((reply as any).pending.state).toBe("dispatched");
		const result = (await pending).result;
		expect(result.answers[0]!.labels).toEqual(["SQLite"]);
		expect(open.answer({ answers: [{ id: "db", values: ["pg"] }] })).toMatch(/already answered/);
		expect(bus.filter((e) => e.channel === ASK_CLOSE).map((e) => e.data)).toEqual([{ id: open.id, outcome: "answered", by: "remote" }]);
	});

	it("offers a non-forked child's waiting question, and resolves it once", async () => {
		const { bus, broker, ctx, tf } = setup();
		tf.children.add({
			uuid: "child-1", parentUuid: "root", type: "worker", failed: false, sessionFile: null,
			spawnedAt: 0, depth: 1, forked: false,
		});
		const answered: AskResult[] = [];
		const pending = {
			requestId: "r",
			envelope: {
				from: { agentId: "child-1", agentType: "worker", depth: 1 },
				via: [],
				asksUserDirectly: false,
				ask: askOf([db]),
			},
			arrivedAt: Date.now(),
			answer: (result: AskResult) => answered.push(result),
		};
		broker.onChildAsk("child-1", pending as never);
		const reference = broker.waitingQuestions[0]!.reference;

		const opening = broker.showWaiting(ctx as never);
		await new Promise((r) => setTimeout(r, 0));
		const open = bus.filter((e) => e.channel === ASK_OPEN).at(-1)!.data as RemoteAsk;
		expect(open.id).toBe(reference);
		open.answer({ answers: [{ id: "db", values: ["lite"] }] });
		expect(await opening).toBe(true);

		expect(answered).toHaveLength(1);
		expect(answered[0]!.answers[0]!.labels).toEqual(["SQLite"]);
		expect(broker.waitingQuestions).toHaveLength(0);
		expect(await broker.showWaiting(ctx as never)).toBe(false);
		expect(open.answer({ answers: [{ id: "db", values: ["pg"] }] })).toMatch(/already answered/);
	});

	it("closes a published waiting question when the child stops, exactly once", async () => {
		const { bus, broker, ctx, tf } = setup();
		tf.children.add({
			uuid: "child-1", parentUuid: "root", type: "worker", failed: false, sessionFile: null,
			spawnedAt: 0, depth: 1, forked: false,
		});
		const answered: AskResult[] = [];
		broker.onChildAsk("child-1", {
			requestId: "r",
			envelope: {
				from: { agentId: "child-1", agentType: "worker", depth: 1 },
				via: [],
				asksUserDirectly: false,
				ask: askOf([db]),
			},
			arrivedAt: Date.now(),
			answer: (result: AskResult) => answered.push(result),
		} as never);
		const reference = broker.waitingQuestions[0]!.reference;

		const opening = broker.showWaiting(ctx as never);
		await new Promise((r) => setTimeout(r, 0));
		const open = bus.filter((e) => e.channel === ASK_OPEN).at(-1)!.data as RemoteAsk;
		expect(open.id).toBe(reference);

		broker.forgetChild("child-1");
		expect(await opening).toBe(true);
		expect(bus.filter((e) => e.channel === ASK_CLOSE).map((e) => e.data)).toEqual([
			{ id: reference, outcome: "cancelled", by: "terminal" },
		]);
		expect(open.answer({ answers: [{ id: "db", values: ["lite"] }] })).toMatch(/already answered/);
		expect(answered).toHaveLength(0);
	});

	it("does not show a queued waiting question after its child stops", async () => {
		const { bus, broker, ctx, tf, terminal } = setup();
		tf.children.add({
			uuid: "child-1", parentUuid: "root", type: "worker", failed: false, sessionFile: null,
			spawnedAt: 0, depth: 1, forked: false,
		});
		broker.onChildAsk("child-1", {
			requestId: "r",
			envelope: {
				from: { agentId: "child-1", agentType: "worker", depth: 1 },
				via: [],
				asksUserDirectly: false,
				ask: askOf([db]),
			},
			arrivedAt: Date.now(),
			answer: () => {},
		} as never);
		const reference = broker.waitingQuestions[0]!.reference;

		// Hold the screen with an ordinary ask, then queue the child's question.
		const first = broker.ask(askOf([name]), ctx as never);
		await new Promise((r) => setTimeout(r, 0));
		const opening = broker.showWaiting(ctx as never);
		broker.forgetChild("child-1");

		terminal()({ outcome: "cancelled", answers: [] });
		await first;
		expect(await opening).toBe(true);
		expect(bus.filter((e) => e.channel === ASK_OPEN).map((e) => (e.data as RemoteAsk).id)).not.toContain(reference);
		expect(broker.waitingQuestions).toHaveLength(0);
	});

	it("closes the overlay when the model answers while the user is looking at it", async () => {
		const { bus, broker, ctx, tf } = setup();
		tf.children.add({
			uuid: "child-1", parentUuid: "root", type: "worker", failed: false, sessionFile: null,
			spawnedAt: 0, depth: 1, forked: false,
		});
		const answered: AskResult[] = [];
		broker.onChildAsk("child-1", {
			requestId: "r",
			envelope: {
				from: { agentId: "child-1", agentType: "worker", depth: 1 },
				via: [],
				asksUserDirectly: false,
				ask: askOf([db]),
			},
			arrivedAt: Date.now(),
			answer: (result: AskResult) => answered.push(result),
		} as never);
		const reference = broker.waitingQuestions[0]!.reference;
		const opening = broker.showWaiting(ctx as never);
		await new Promise((r) => setTimeout(r, 0));
		const open = bus.filter((e) => e.channel === ASK_OPEN).at(-1)!.data as RemoteAsk;

		expect(broker.answer(reference, [{ id: "db", value: "lite" }])).toBeNull();
		expect(await opening).toBe(true);
		expect(answered).toHaveLength(1);
		expect(bus.filter((e) => e.channel === ASK_CLOSE).map((e) => e.data)).toEqual([
			{ id: reference, outcome: "answered", by: "terminal" },
		]);
		expect(open.answer({ answers: [{ id: "db", values: ["pg"] }] })).toMatch(/already answered/);
	});

	it("closes a published waiting question when this agent stops without answering", async () => {
		const { bus, broker, ctx, tf } = setup();
		tf.children.add({
			uuid: "child-1", parentUuid: "root", type: "worker", failed: false, sessionFile: null,
			spawnedAt: 0, depth: 1, forked: false,
		});
		const answered: AskResult[] = [];
		broker.onChildAsk("child-1", {
			requestId: "r",
			envelope: {
				from: { agentId: "child-1", agentType: "worker", depth: 1 },
				via: [],
				asksUserDirectly: false,
				ask: askOf([db]),
			},
			arrivedAt: Date.now(),
			answer: (result: AskResult) => answered.push(result),
		} as never);
		const reference = broker.waitingQuestions[0]!.reference;
		const opening = broker.showWaiting(ctx as never);
		await new Promise((r) => setTimeout(r, 0));

		broker.releaseAsUnattended();
		expect(await opening).toBe(true);
		expect(answered[0]!.outcome).toBe("unattended");
		expect(bus.filter((e) => e.channel === ASK_CLOSE).map((e) => e.data)).toEqual([
			{ id: reference, outcome: "unattended", by: "terminal" },
		]);
	});

	it("drops a stopped child's waiting question instead of answering a dead child", async () => {
		const { broker, ctx, tf } = setup();
		tf.children.add({
			uuid: "child-1", parentUuid: "root", type: "worker", failed: false, sessionFile: null,
			spawnedAt: 0, depth: 1, forked: false,
		});
		const answered: AskResult[] = [];
		broker.onChildAsk("child-1", {
			requestId: "r",
			envelope: {
				from: { agentId: "child-1", agentType: "worker", depth: 1 },
				via: [],
				asksUserDirectly: false,
				ask: askOf([db]),
			},
			arrivedAt: Date.now(),
			answer: (result: AskResult) => answered.push(result),
		} as never);
		const reference = broker.waitingQuestions[0]!.reference;

		broker.forgetChild("child-1");

		expect(broker.waitingQuestions).toHaveLength(0);
		expect(broker.answer(reference, [{ id: "db", value: "lite" }])).toMatch(/Nothing is waiting/);
		expect(answered).toHaveLength(0);
		expect(await broker.showWaiting(ctx as never)).toBe(false);
	});

	it("tells the remote when the terminal answered", async () => {
		const { bus, broker, ctx, terminal } = setup();
		const pending = broker.ask(askOf([db]), ctx as never);
		await new Promise((r) => setTimeout(r, 0));
		const open = bus.find((e) => e.channel === ASK_OPEN)!.data as RemoteAsk;
		terminal()({ outcome: "cancelled", answers: [] });
		await pending;
		expect(bus.filter((e) => e.channel === ASK_CLOSE).map((e) => e.data)).toEqual([{ id: open.id, outcome: "cancelled", by: "terminal" }]);
		expect(open.answer({ outcome: "cancelled" })).toMatch(/already answered/);
	});

	it("puts the ask away without answering it, and brings it back with its state", async () => {
		const { bus, broker, ctx, handle, component } = setup();
		const pending = broker.ask(askOf([db, name]), ctx as never);
		await new Promise((r) => setTimeout(r, 0));
		const open = bus.find((e) => e.channel === ASK_OPEN)!.data as RemoteAsk;
		// The overlay ignores keys that arrive right as it opens.
		await new Promise((r) => setTimeout(r, 400));
		component().handleInput!("1");
		component().handleInput!("\x1bh");
		expect(handle.hidden).toBe(true);
		expect(broker.hiddenCount).toBe(1);
		// Hidden is not answered, cancelled, or gone from the phone.
		expect(bus.filter((e) => e.channel === ASK_CLOSE)).toHaveLength(0);
		const reply = open.answer({ answers: [{ id: "db", values: ["lite"] }] });
		expect(typeof reply).toBe("object");
		expect((reply as any).pending.state).toBe("dispatched");
		const result = (await pending).result;
		expect(result.answers[0]!.values).toEqual(["lite"]);
	});

	it("reopens the put-away ask with every answer it had", async () => {
		const { broker, ctx, handle, component } = setup();
		const pending = broker.ask(askOf([db, name]), ctx as never);
		await new Promise((r) => setTimeout(r, 400));
		component().handleInput!("1");
		component().handleInput!("\x1bh");
		expect(broker.reopen()).toBe(true);
		expect(handle.hidden).toBe(false);
		expect(handle.focused).toBe(true);
		// The answer picked before hiding is still there, so an explicit submit sees it.
		component().handleInput!("\x1b[13;5u");
		const result = (await pending).result;
		expect(result.answers[0]!.values).toEqual(["pg"]);
		expect(broker.hiddenCount).toBe(0);
	});

	it("writes the question before it is shown, and marks it done only on an answer", async () => {
		const { entries, broker, ctx, component } = setup();
		const pending = broker.ask(askOf([db]), ctx as never);
		await new Promise((r) => setTimeout(r, 400));
		// The question is in the session before any overlay can be killed.
		expect(entries[0]!.type).toBe(PENDING_ENTRY);
		expect(entries[0]!.data).toMatchObject({ ask: { questions: [{ id: "db", prompt: "Which database?" }] } });
		expect(entries.some((entry) => entry.type === DONE_ENTRY)).toBe(false);
		// Picking is not submitting; the explicit send is.
		component().handleInput!("1");
		expect(entries.some((entry) => entry.type === DONE_ENTRY)).toBe(false);
		component().handleInput!("\x1b[13;5u");
		await pending;
		expect(entries.some((entry) => entry.type === DONE_ENTRY)).toBe(true);
	});

	it("leaves a question whose terminal went away pending, never answered", async () => {
		const { entries, broker, ctx, terminal } = setup();
		const pending = broker.ask(askOf([db]), ctx as never);
		await new Promise((r) => setTimeout(r, 0));
		// pi disposes the custom UI and its promise settles with nothing when the
		// session stops: no answer was given, and the tool call ended with it.
		terminal()(undefined as never);
		await pending;
		expect(entries.some((entry) => entry.type === DONE_ENTRY)).toBe(false);
		expect(entries[0]!.type).toBe(PENDING_ENTRY);
	});
});
