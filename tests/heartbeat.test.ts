/** §8. A subagent that waits for its own subagents says so, or its parent takes the silence for a hang. */
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ENV } from "../extensions/agents/env.js";
import { CLAUDE, start } from "./setup/session.js";

const entry = process.argv[1]!;
beforeEach(() => {
	process.argv[1] = fileURLToPath(new URL("./fixtures/fake-pi.mjs", import.meta.url));
	vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
});
afterEach(() => {
	process.argv[1] = entry;
	vi.useRealTimers();
	vi.unstubAllEnvs();
});

const KEY = "pi-taskforce-waiting";
const spawn = { name: "Agent", arguments: { description: "look", prompt: "Look around", subagent_type: "general" } };

async function waitingSession() {
	const setStatus = vi.fn();
	const theme = { fg: (_color: string, text: string) => text };
	const ui = new Proxy({ setStatus, theme }, { get: (target, key) => (target as any)[key] ?? vi.fn() });
	const started = await start(CLAUDE, { bindings: { mode: "rpc", uiContext: ui } });
	const sent = () => setStatus.mock.calls.filter(([key]) => key === KEY).map(([, text]) => text);
	return { ...started, sent };
}

describe("a subagent waiting for its own subagents", () => {
	beforeEach(() => {
		vi.stubEnv(ENV.agentId, "child");
		vi.stubEnv(ENV.parentId, "root");
	});

	it("keeps telling its parent while one runs, also without background commands", async () => {
		vi.stubEnv("FAKE_PI_SCRIPT", "hang");
		vi.stubEnv(ENV.features, JSON.stringify({ shells: false }));
		const { run, sent } = await waitingSession();
		await vi.advanceTimersByTimeAsync(20_000);
		expect(sent()).toEqual([]);
		await run(spawn);
		const before = sent().length;
		await vi.advanceTimersByTimeAsync(20_000);
		expect(sent().slice(before)).toEqual(Array(4).fill("waiting for 1 subagent"));
	});

	it("stops when the last one has ended, so a real hang is still noticed", async () => {
		vi.stubEnv("FAKE_PI_SCRIPT", "finish");
		const { run, sent } = await waitingSession();
		await run(spawn);
		await vi.waitFor(() => expect(sent().at(-1)).toBeUndefined());
		const before = sent().length;
		await vi.advanceTimersByTimeAsync(20_000);
		expect(sent()).toHaveLength(before);
	});
});

it("a root session has no parent to tell", async () => {
	vi.stubEnv("FAKE_PI_SCRIPT", "hang");
	const { run, sent } = await waitingSession();
	await run(spawn);
	await vi.advanceTimersByTimeAsync(20_000);
	expect(sent()).toEqual([]);
});
