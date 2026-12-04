/**
 * §16. The real producer in a real `pi --mode rpc` process: an adapter loaded by
 * the same Pi registers on the shared bus, the production broker opens one
 * grouped ask, and the adapter's answer callback settles it. No dialogs are
 * emitted and no network or private transcript is involved.
 *
 * Both load orders are covered: the producer extension before the adapter, and
 * the adapter before the producer.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { RpcProcess, type RpcMessage } from "../extensions/agents/rpc.js";

const extension = fileURLToPath(new URL("../extensions/index.ts", import.meta.url));
const probe = fileURLToPath(new URL("./fixtures/rpc-frontend-probe.ts", import.meta.url));

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function waitFor<T>(check: () => T | null | undefined, timeout = 15_000): Promise<T> {
	const started = Date.now();
	for (;;) {
		const value = check();
		if (value) return value;
		if (Date.now() - started > timeout) throw new Error("timed out waiting for the real RPC frontend");
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

async function askThroughRealRpc(order: "producer-first" | "adapter-first"): Promise<void> {
	const work = mkdtempSync(join(tmpdir(), "taskforce-rpc-frontend-"));
	dirs.push(work);
	const sessions = join(work, "sessions");
	mkdirSync(join(work, "agent"), { recursive: true });
	mkdirSync(join(work, "agents"), { recursive: true });
	mkdirSync(sessions, { recursive: true });

	const widgets: any[] = [];
	const dialogs: string[] = [];
	const extensions = order === "producer-first" ? [extension, probe] : [probe, extension];
	const rpc = new RpcProcess({
		command: execFileSync("which", ["pi"], { encoding: "utf8" }).trim(),
		args: [
			"--mode", "rpc",
			"--no-extensions",
			...extensions.flatMap((path) => ["-e", path]),
			"--session-dir", sessions,
			"--provider", "synthetic",
			"--model", "fake-1",
			"--thinking", "off",
			"--no-builtin-tools",
		],
		cwd: work,
		env: {
			...process.env,
			PI_OFFLINE: "1",
			PI_CODING_AGENT_DIR: join(work, "agent"),
			HARNESSKIT_AGENT_DIR: join(work, "agents"),
		},
	});
	rpc.on((message: RpcMessage) => {
		if (message.type !== "extension_ui_request") return;
		if (message.method === "setWidget" && message.widgetKey === "rpc-frontend-probe") {
			const line = Array.isArray(message.widgetLines) ? message.widgetLines[0] : undefined;
			if (typeof line === "string") widgets.push(JSON.parse(line));
		} else if (message.method === "select" || message.method === "input") {
			dialogs.push(String(message.method));
		}
	});

	try {
		await rpc.send({ type: "prompt", message: "Ask which target to build." });
		const registered = await waitFor(() => widgets.find((widget) => widget.kind === "registered"));
		expect(registered.data.capabilities).toContain("ask");
		const open = await waitFor(() => widgets.find((widget) => widget.kind === "open"));
		expect(open.questions[0].id).toBe("target");

		await rpc.send({
			type: "prompt",
			message: `/probe-answer ${JSON.stringify({
				askId: open.id,
				input: { outcome: "answered", answers: [{ id: "target", values: ["android"] }] },
			})}`,
		});
		const ack = await waitFor(() => widgets.find((widget) => widget.kind === "ack"));
		expect(ack.ok).toBe(true);
		expect(ack.reply).toMatchObject({ pending: { state: "dispatched", retry: false } });
		const close = await waitFor(() => widgets.find((widget) => widget.kind === "close"));
		expect(close.data).toEqual({ id: open.id, outcome: "answered", by: "remote" });
		expect(dialogs).toEqual([]);
	} finally {
		await rpc.stop();
	}
}

describe("§16 a real RPC Pi process uses the negotiated grouped ask", () => {
	it("works when the producer extension loads before the adapter", async () => {
		await askThroughRealRpc("producer-first");
	}, 30_000);

	it("works when the adapter registers before the producer binds its session", async () => {
		await askThroughRealRpc("adapter-first");
	}, 30_000);
});
