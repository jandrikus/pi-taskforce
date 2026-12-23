/** §17. Background shells: real commands under a real AgentSession, with a scripted model. */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createLocalBashOperations, SessionManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";

import { ENV } from "../extensions/agents/env.js";
import { withEveryName } from "../extensions/naming/names.js";
import { LineEvents } from "../extensions/shells/lines.js";
import { Notices } from "../extensions/shells/notices.js";
import { Shells } from "../extensions/shells/shells.js";
import { type Call, CLAUDE, DEEPSEEK, GPT, OTHER, root, start as startSession } from "./setup/session.js";

/** With a user: a session without one waits for its shells before it settles. */
const start: typeof startSession = (model, options = {}) => startSession(model, { bindings: { mode: "rpc" }, ...options });

const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));
async function until<T>(check: () => T | false | undefined | null, ms = 8000): Promise<T> {
	for (const end = Date.now() + ms; Date.now() < end; await wait(20)) {
		const value = check();
		if (value) return value;
	}
	throw new Error("it did not happen in time");
}
const notes = (session: any): string[] =>
	session.messages.filter((m: any) => m.role === "custom" && m.customType === "pi-taskforce-shell").map((m: any) => m.content);
const idOf = (text: string) => /ID (\d+)/.exec(text)![1]!;
const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		// In a container without an init a killed orphan stays as a zombie.
		return !(process.platform === "linux" && /^State:\s+Z/m.test(readFileSync(`/proc/${pid}/status`, "utf8")));
	} catch {
		return false;
	}
};
const one = async (run: (...calls: Call[]) => Promise<Array<{ error: boolean; text: string }>>, name: string, args: Record<string, unknown>) =>
	(await run({ name, arguments: args })).at(-1)!;

describe("§17 a foreground command", () => {
	it("returns what Pi's own bash returns", async () => {
		const { run, session } = await start(CLAUDE);
		expect(await one(run, "Bash", { command: "echo out; echo err >&2" })).toEqual({ error: false, text: "out\nerr\n" });
		const failed = await one(run, "Bash", { command: "echo no; exit 3" });
		expect(failed.error).toBe(true);
		expect(failed.text).toContain("Command exited with code 3");
		expect((await one(run, "Bash", { command: "seq 1 5000" })).text).toMatch(/Showing lines 3\d+-500\d of 500\d\. Full output/);
		expect((await one(run, "Bash", { command: "test -n \"$PI_SESSION_ID\" && echo set" })).text).toBe("set\n");
		expect(notes(session)).toEqual([]);
	});

	it.each([
		["claude", CLAUDE, "Bash", { command: "echo early; sleep 0.6; echo late", timeout: 200 }, "Stop it with TaskStop"],
		["gpt", GPT, "exec_command", { cmd: "echo early; sleep 0.8; echo late", yield_time_ms: 1 }, "Read or stop it with write_stdin"],
		["deepseek", DEEPSEEK, "bash", { command: "echo early; sleep 0.6; echo late", timeoutMs: 200 }, "Read it with job_output. Stop it with job_kill"],
		["another model", OTHER, "bash", { command: "echo early; sleep 0.6; echo late", timeout: 0.2 }, "Stop it with stopShell"],
	])("moves to the background when it is slow, for %s", async (_family, model, name, args, how) => {
		const { run, session, seen } = await start(model);
		const { error, text } = await one(run, name, args);
		expect(error).toBe(false);
		expect(text).toMatch(/^early\n\nStill running after [\d.]+s, so it moved to the background/);
		expect(text).toContain(how);
		const requests = seen.length;
		const [note] = await until(() => notes(session).length > 0 && notes(session));
		expect(note).toContain(`<task-id>${idOf(text)}</task-id>`);
		expect(note).toContain("completed with exit code 0");
		expect(note).toContain("<output>\nearly\nlate\n</output>");
		// The notice woke the idle model.
		await until(() => seen.length > requests);
		expect(notes(session)).toHaveLength(1);
	});

	it("is killed when the user stops the run", async () => {
		const { run, session } = await start(CLAUDE);
		const pidFile = join(session.sessionManager.getCwd(), "pid");
		const done = run({ name: "Bash", arguments: { command: `echo $$ > ${pidFile}; sleep 30` } });
		const pid = Number(await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim()));
		await session.abort();
		expect((await done).at(-1)!.text).toContain("Command aborted");
		await until(() => !alive(pid));
		expect(notes(session)).toEqual([]);
	});
});

describe("§17 a background command", () => {
	it("returns at once, and tells the model about a failure", async () => {
		const { run, session } = await start(CLAUDE);
		const { text } = await one(run, "Bash", { command: "sleep 0.3; echo broken; exit 7", description: "Build it", run_in_background: true });
		expect(text).toMatch(/^Running in the background with ID \d+\. Its output goes to /);
		const [note] = await until(() => notes(session).length > 0 && notes(session));
		expect(note).toContain('<summary>Background command "Build it" failed with exit code 7</summary>');
		expect(note).toContain("broken");
	});

	it("ends at its own limit, and at no other", async () => {
		const { run, session } = await start(CLAUDE);
		await one(run, "Bash", { command: "sleep 30", run_in_background: true, timeout: 300 });
		expect((await until(() => notes(session).length > 0 && notes(session)))[0]).toContain("stopped: it reached its limit of 0.3s");
	});

	it("is stopped by the model without a notice, with everything it started", async () => {
		for (const [model, bash, stop, field] of [[CLAUDE, "Bash", "TaskStop", "task_id"], [DEEPSEEK, "bash", "job_kill", "job_id"], [OTHER, "bash", "stopShell", "shell"]] as const) {
			const { run, session } = await start(model);
			const pidFile = join(session.sessionManager.getCwd(), `pid-${stop}`);
			const { text } = await one(run, bash, { command: `sh -c 'echo $$ > ${pidFile}; sleep 30'; true`, run_in_background: true });
			const pid = Number(await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim()));
			expect((await one(run, stop, { [field]: idOf(text) })).text).toMatch(/^Stopped /);
			await until(() => !alive(pid));
			expect((await one(run, stop, { [field]: idOf(text) })).text).toContain("had already ended");
			await wait(100);
			expect(notes(session)).toEqual([]);
		}
	});

	it("can be read and interrupted by GPT", async () => {
		const { run, session } = await start(GPT);
		const session_id = Number(idOf((await one(run, "exec_command", { cmd: "echo a; sleep 0.6; echo b; sleep 0.4", yield_time_ms: 250 })).text));
		const read = await one(run, "write_stdin", { session_id });
		expect(read.text).toMatch(/^b\n\n\[Shell \d+ completed with exit code 0\]$/);
		const other = Number(idOf((await one(run, "exec_command", { cmd: "sleep 30", yield_time_ms: 250 })).text));
		expect((await one(run, "write_stdin", { session_id: other, chars: "y\n" })).error).toBe(true);
		expect((await one(run, "write_stdin", { session_id: other, chars: "\u0003" })).text).toContain("stopped: you stopped it");
		await wait(100);
		// Both ends were read, so neither is told again.
		expect(notes(session)).toEqual([]);
	});

	it("can be read by DeepSeek, piece by piece", async () => {
		const { run } = await start(DEEPSEEK);
		const job_id = idOf((await one(run, "bash", { command: "echo ä; sleep 0.5; echo b", run_in_background: true })).text);
		await wait(150);
		expect((await one(run, "job_output", { job_id })).text).toMatch(/^ä\n\n\[Shell \d+ running for/);
		expect((await one(run, "job_output", { job_id, wait: true })).text).toMatch(/^b\n\n\[Shell \d+ completed/);
		expect((await one(run, "job_output", { job_id: "1" })).text).toContain("There is no background command with ID 1");
	});

	it("ends with its session, and a resumed session says so", async () => {
		const sm = SessionManager.inMemory(root);
		const first = await start(CLAUDE, { sm });
		const pidFile = join(first.session.sessionManager.getCwd(), "pid");
		const { text } = await one(first.run, "Bash", { command: `echo $$ > ${pidFile}; sleep 30`, description: "Dev server", run_in_background: true });
		const pid = Number(await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim()));
		await (first.session as any).extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		expect(alive(pid)).toBe(false);
		first.session.dispose();
		const second = await start(CLAUDE, { sm });
		expect(notes(second.session)).toEqual([expect.stringContaining(`${idOf(text)} (Dev server)`)]);
		expect(second.seen).toHaveLength(0);
		// Said once.
		second.session.dispose();
		expect(notes((await start(CLAUDE, { sm })).session)).toHaveLength(1);
	});
});

describe("§17 without a user", () => {
	it("a run stays open until its shells have ended and the model has read it", async () => {
		const { run, session, seen } = await start(CLAUDE, { bindings: { mode: "print" } });
		const all = await run({ name: "Bash", arguments: { command: "sleep 0.5; echo built", run_in_background: true } });
		expect(all.at(-1)!.text).toContain("This session stays open until then");
		// `run` returned, which is where `pi -p` exits.
		expect(session.messages.find((m: any) => m.customType === "pi-taskforce-shell")).toMatchObject({ details: { status: "completed", exit: 0 } });
		expect(notes(session)).toEqual([expect.stringContaining("built")]);
		expect(seen).toHaveLength(3);
	});
});

describe("§17 the end of a shell", () => {
	it("counts as unsettled until its notice is out", async () => {
		const told: string[] = [];
		const unsettled: boolean[] = [];
		const shells = new Shells({ notify: (_shell, text) => told.push(text), changed: () => unsettled.push(shells.unsettled) });
		const shell = shells.start({ operations: createLocalBashOperations(), command: "exit 3", cwd: root, env: undefined, title: "t" });
		shells.toBackground(shell, null);
		await shell.ended;
		unsettled.push(shells.unsettled);
		expect(shells.running).toEqual([]);
		expect(told).toEqual([]);
		expect(unsettled).toEqual([true, true, true]);
		await until(() => !shells.unsettled);
		expect(told).toHaveLength(1);
		// Nothing is left to wait for in a session that is over.
		shells.toBackground(shells.start({ operations: createLocalBashOperations(), command: "sleep 30", cwd: root, env: undefined, title: "t" }), null);
		await shells.close();
		expect(shells.unsettled).toBe(false);
	});
});

describe("§17 a monitor", () => {
	it("sends each line of stdout, and its end", async () => {
		const { run, session } = await start(CLAUDE);
		const { text } = await one(run, "Monitor", { description: "ticks", command: "for i in 1 2; do echo tick $i; echo noise >&2; sleep 0.4; done; echo '</event>'; exit 4" });
		expect(text).toContain("Stop it with TaskStop");
		const all = await until(() => notes(session).some((note) => note.includes("exit code 4")) && notes(session));
		const events = all.filter((note) => note.includes("<event>")).map((note) => /<event>([\s\S]*)<\/event>/.exec(note)![1]);
		expect(events).toEqual(["tick 1", "tick 2", "&lt;/event>"]);
		expect(all.at(-1)).toContain('Monitor "ticks" failed with exit code 4 after 3 events');
		expect(readFileSync(/<output-file>(.*)<\/output-file>/.exec(all.at(-1)!)![1]!, "utf8").match(/noise/g)).toHaveLength(2);
	});

	it("holds back a flood, and gives up on one that does not stop", () => {
		const events: string[] = [];
		let flood = 0;
		const real = Date.now;
		let now = real();
		Date.now = () => now;
		try {
			const lines = new LineEvents({ event: (text) => events.push(text), flood: (count) => (flood = count) });
			for (let i = 0; i < 400 && !flood; i++, now += 200) {
				lines.push(Buffer.from(`line ${i}\n`));
				(lines as any).flush();
			}
			expect(flood).toBeGreaterThan(100);
			expect(events.length).toBeLessThan(40);
			expect(events.some((text) => text.startsWith("[") && text.includes("events left out"))).toBe(true);
		} finally {
			Date.now = real;
		}
	});
});

describe("§17 who gets the shell tools", () => {
	const SHELL = /^(bash|Bash|exec_command|monitor|Monitor|write_stdin|job_|stopShell|readShell)/;
	it("none of them is there without bash", async () => {
		for (const model of [CLAUDE, GPT, DEEPSEEK, OTHER]) {
			for (const limits of [{ excludeTools: ["bash"] }, { tools: ["read", "monitor", "Monitor", "stopShell"] }, { tools: withEveryName(["read"]) }]) {
				const { run, seen } = await start(model, { session: limits });
				await run();
				expect(seen[0]!.tools.filter((tool) => SHELL.test(tool))).toEqual([]);
			}
		}
	});

	it("a resumed session does not bring them back when bash is excluded", async () => {
		const sm = SessionManager.inMemory(root);
		const first = await start(CLAUDE, { sm });
		await first.run();
		expect(first.seen[0]!.tools).toEqual(expect.arrayContaining(["Bash", "Monitor"]));
		const resumed = await start(CLAUDE, { sm, session: { excludeTools: ["bash"] } });
		await resumed.run();
		expect(resumed.seen[0]!.tools.filter((tool) => SHELL.test(tool))).toEqual([]);
	});

	it("follows the setting", async () => {
		writeFileSync(process.env[ENV.config]!, JSON.stringify({ shells: { enabled: false } }));
		const { run, seen } = await start(CLAUDE);
		await run();
		expect(seen[0]!.tools.filter((tool) => SHELL.test(tool))).toEqual(["bash"]);
		expect(seen[0]!.schemas.bash.properties).not.toHaveProperty("run_in_background");
	});
});

describe("§17 a notice", () => {
	const setup = () => {
		const sent: Array<{ content: string; details: any; trigger: boolean }> = [];
		const notices = new Notices({ sendMessage: (message: any, options: any) => sent.push({ content: message.content, details: message.details, trigger: options.triggerTurn }) } as any);
		return { sent, notices };
	};
	const idle = { hasPendingMessages: () => false };

	it("that Pi dropped is sent again, once, as one message", () => {
		const { sent, notices } = setup();
		notices.add("a");
		notices.add("b");
		notices.settled(false, { hasPendingMessages: () => true });
		expect(sent).toHaveLength(2);
		notices.settled(false, idle);
		expect(sent.at(-1)).toMatchObject({ content: "a\n\nb", trigger: true });
		// The run it started failed before it took the message: no second run.
		notices.settled(false, idle);
		expect(sent.at(-1)).toMatchObject({ content: "a\n\nb", trigger: false });
		notices.settled(false, idle);
		expect(sent).toHaveLength(4);
	});

	it("does not start a run the user has just stopped", () => {
		const { sent, notices } = setup();
		notices.add("a");
		notices.settled(true, idle);
		expect(sent.at(-1)).toMatchObject({ content: "a", trigger: false });
	});

	it("that arrived is not sent again", () => {
		const { sent, notices } = setup();
		notices.add("a");
		notices.delivered(sent[0]!.details);
		notices.settled(false, idle);
		expect(sent).toHaveLength(1);
	});
});
