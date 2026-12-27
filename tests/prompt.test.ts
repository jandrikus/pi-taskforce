/** §15. The prompt stays in pi's own sections, so what others add and change in it reaches the model. */
import { describe, expect, it } from "vitest";

import { NATIVE_OPENING } from "../extensions/agents/identity.js";
import { CLAUDE, codemode, OTHER, start } from "./setup/session.js";

describe("a session's prompt", () => {
	it("keeps codemode's section, which pi writes after this extension ran", async () => {
		const { session, run, seen } = await start(OTHER, { after: [codemode] });
		session.setActiveToolsByName([...session.getActiveToolNames(), "codemode"]);
		await run();
		expect(seen[0]!.tools).toContain("codemode");
		expect(seen[0]!.prompt).toMatch(/<codemode>\n[\s\S]*script_only/);
		expect(seen[0]!.prompt.startsWith(`${NATIVE_OPENING}\n\n<tools>\n`)).toBe(true);
		expect(seen[0]!.sections.taskforce).toContain("TODO");
	});

	it("follows a section and a tool that change during a run", async () => {
		const live = (pi: any) => {
			let turn = 0;
			pi.on("before_agent_start", (event: any) => { event.systemPromptOptions.sections.live = `run ${++turn}`; });
			pi.registerTool({
				name: "extra", label: "Extra", description: "Extra", promptSnippet: "An extra tool", parameters: { type: "object", properties: {} },
				execute: async () => {
					pi.setActiveTools(pi.getActiveTools().filter((name: string) => name !== "extra"));
					return { content: [{ type: "text", text: "gone" }], details: {} };
				},
			});
		};
		const { run, seen } = await start(OTHER, { after: [live] });
		await run({ name: "extra", arguments: {} });
		await run();
		expect(seen.map((request) => request.sections.live)).toEqual(["run 1", "run 1", "run 2"].map((text) => `<live>\n${text}\n</live>`));
		expect(seen.map((request) => request.prompt.includes("An extra tool"))).toEqual([true, false, false]);
	});

	it("adds its text to a prompt another extension already replaced", async () => {
		const force = (pi: any) => pi.on("before_agent_start", () => ({ systemPrompt: "Replaced." }));
		const { run, seen } = await start(CLAUDE, { before: [force], skill: true });
		await run();
		expect(seen[0]!.prompt.startsWith("Replaced.\n\n")).toBe(true);
		expect(seen[0]!.prompt).toContain("TODO");
		expect(seen[0]!.prompt).toContain("Use the Read tool to load a skill's file");
	});
});
