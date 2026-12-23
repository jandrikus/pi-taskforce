/** §8, §13. `pi -p` exits when the agent settles, so it stays until its subagents have reported. */
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CLAUDE, start } from "./setup/session.js";

const entry = process.argv[1]!;
beforeEach(() => {
	process.argv[1] = fileURLToPath(new URL("./fixtures/fake-pi.mjs", import.meta.url));
});
afterEach(() => {
	process.argv[1] = entry;
	vi.unstubAllEnvs();
});

const spawn = { name: "Agent", arguments: { description: "look", prompt: "Look around", subagent_type: "general" } };
const custom = (session: any, type: string): string[] =>
	session.messages.filter((m: any) => m.role === "custom" && m.customType === `pi-taskforce-${type}`).map((m: any) => m.content);

describe("a run without a user", () => {
	it("has read its subagent's report when it ends", async () => {
		vi.stubEnv("FAKE_PI_SCRIPT", "finish");
		const { run, session, seen } = await start(CLAUDE, { bindings: { mode: "print" } });
		await run(spawn);
		// `run` returned, which is where `pi -p` exits.
		expect(custom(session, "report")).toEqual([expect.stringContaining("the parser lives in src/parse.ts")]);
		expect(session.messages.at(-1)).toMatchObject({ role: "assistant" });
		expect(seen).toHaveLength(3);
	});

	it("reads its subagent's question, and does not hang when it leaves it open", async () => {
		vi.stubEnv("FAKE_PI_SCRIPT", "ask");
		const { run, session } = await start(CLAUDE, { bindings: { mode: "print" } });
		await run(spawn);
		expect(custom(session, "question")).toEqual([expect.stringContaining("Which color?")]);
		expect(custom(session, "report")).toEqual([expect.stringContaining("unattended")]);
	});

	it("does not wait when a user is there", async () => {
		vi.stubEnv("FAKE_PI_SCRIPT", "hang");
		const { run, session } = await start(CLAUDE, { bindings: { mode: "rpc" } });
		await run(spawn);
		expect(custom(session, "report")).toEqual([]);
	});
});
