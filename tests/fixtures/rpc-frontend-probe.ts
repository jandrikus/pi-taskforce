/**
 * A synthetic provider and a frontend stand-in for the real RPC end-to-end test.
 *
 * The first model request asks the real `ask` tool, so the production broker
 * opens a grouped ask. The test then answers through a command, which calls the
 * published in-process callback exactly as Rune's adapter does. No network, no
 * paid model, no private transcript.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";

const WIDGET = "rpc-frontend-probe";

export default function (pi: ExtensionAPI) {
	let ctx: any = null;
	let registered = false;
	const asks = new Map<string, any>();

	pi.registerProvider("synthetic", {
		name: "RPC frontend probe",
		apiKey: "probe",
		api: "probe-api",
		baseUrl: "http://127.0.0.1:9/unused",
		models: [
			{
				id: "fake-1",
				name: "Fake 1",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 200_000,
				maxTokens: 4096,
			},
		],
		streamSimple(model: any, context: any) {
			const stream = createAssistantMessageEventStream();
			const sawResult = context.messages.some((message: any) => message.role === "toolResult");
			const content = sawResult
				? [{ type: "text", text: "answered" }]
				: [
						{
							type: "toolCall",
							id: "call_probe_ask",
							name: "ask",
							arguments: {
								context: "The real RPC grouped ask",
								questions: [
									{
										id: "target",
										prompt: "Which target?",
										options: [
											{ value: "android", label: "Android" },
											{ value: "ios", label: "iOS" },
										],
									},
								],
							},
						},
					];
			const final: any = {
				role: "assistant",
				content,
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: {
					input: 1,
					output: 1,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 2,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: sawResult ? "stop" : "toolUse",
				timestamp: Date.now(),
			};
			stream.push({ type: "start", partial: final });
			stream.push({ type: "text_end", contentIndex: 0, content: "", partial: final });
			stream.end(final);
			return stream;
		},
	});

	pi.events.on("taskforce:frontend:registered", (data: any) => {
		registered = true;
		ctx?.ui.setWidget(WIDGET, [JSON.stringify({ kind: "registered", data })]);
	});
	pi.events.on("ask:open", (ask: any) => {
		// Before the producer acks this instance, a recovered ask may still be
		// broadcast for other remotes. This adapter claims nothing until then.
		if (!registered) return;
		asks.set(ask.id, ask);
		ctx?.ui.setWidget(WIDGET, [JSON.stringify({ kind: "open", id: ask.id, questions: ask.ask.questions })]);
	});
	pi.events.on("ask:close", (data: any) => {
		asks.delete(data.id);
		ctx?.ui.setWidget(WIDGET, [JSON.stringify({ kind: "close", data })]);
	});
	pi.events.on("taskforce:frontend:withdraw", (data: any) => {
		for (const id of data.askIds ?? []) asks.delete(id);
		ctx?.ui.setWidget(WIDGET, [JSON.stringify({ kind: "withdraw", data })]);
	});

	pi.registerCommand("probe-answer", {
		description: "Internal: answer the grouped ask through the producer callback.",
		handler: async (args: string) => {
			let body: any;
			try {
				body = JSON.parse(args);
			} catch {
				ctx?.ui.setWidget(WIDGET, [JSON.stringify({ kind: "ack", ok: false, reason: "malformed" })]);
				return;
			}
			const ask = asks.get(body.askId);
			if (!ask) {
				ctx?.ui.setWidget(WIDGET, [JSON.stringify({ kind: "ack", ok: false, reason: "no open ask" })]);
				return;
			}
			const reply = ask.answer(body.input);
			ctx?.ui.setWidget(
				WIDGET,
				[JSON.stringify({ kind: "ack", ok: typeof reply !== "string", reply: reply ?? null })],
			);
		},
	});

	pi.on("session_start", async (_event: any, next: any) => {
		ctx = next;
		pi.events.emit("taskforce:frontend:register", {
			v: 1,
			frontendId: "rpc-probe-1",
			sessionId: next.sessionManager.getSessionId(),
			capabilities: ["ask"],
		});
	});

	pi.on("session_shutdown", async () => {
		registered = false;
		pi.events.emit("taskforce:frontend:unregister", {
			v: 1,
			frontendId: "rpc-probe-1",
			sessionId: ctx?.sessionManager.getSessionId() ?? "",
			reason: "shutdown",
		});
		ctx = null;
	});
}
