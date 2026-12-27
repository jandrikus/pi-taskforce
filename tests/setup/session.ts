/** A real AgentSession with this extension and a scripted model. There is no network. */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssistantMessageEventStream, getCurrentSystemMessage, getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai";
import { createAgentSession, createCodemodeExtension, DefaultResourceLoader, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach } from "vitest";

import { ENV } from "../../extensions/agents/env.js";
import taskforce from "../../extensions/index.js";

export const modelOf = (id: string) => ({
	id, name: id, provider: "synthetic", api: "synthetic", reasoning: false, input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100_000, maxTokens: 100,
}) as any;
export const CLAUDE = modelOf("claude-opus-5-6");
export const GPT = { ...modelOf("gpt-6.3-astra"), compat: { supportsOpenAIGrammarTools: true } };
/** A GPT behind an API without freeform tools. */
export const GPT_JSON = modelOf("openai/gpt-6.3-astra");
export const DEEPSEEK = modelOf("deepseek-v4-pro");
export const OTHER = modelOf("mimo-v2.5-pro");

/** Pi's own codemode, with one tool that only its scripts can call. */
export const codemode = (pi: any): void => {
	createCodemodeExtension()(pi);
	pi.registerTool({
		name: "script_only", label: "Script only", description: "Reached from scripts", exposure: "codemode",
		parameters: { type: "object", properties: {} }, execute: async () => ({ content: [], details: {} }),
	});
};

export type Call = { name: string; arguments: Record<string, unknown> };
/** `prompt` is the system prompt as a provider without mid-conversation updates gets it. */
export type Seen = { system: string; prompt: string; sections: Record<string, string | null>; tools: string[]; schemas: Record<string, any> };

export let root: string;
const open: any[] = [];
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "taskforce-naming-"));
	process.env[ENV.config] = join(root, "settings.json");
	writeFileSync(process.env[ENV.config]!, "{}");
});
afterEach(async () => {
	for (const session of open.splice(0)) session.dispose();
	delete process.env[ENV.config];
	rmSync(root, { recursive: true, force: true });
});

export async function start(model: any, options: { naming?: string; bindings?: object; sm?: SessionManager; session?: object; skill?: boolean; before?: any[]; after?: any[] } = {}) {
	if (options.naming) writeFileSync(process.env[ENV.config]!, JSON.stringify({ tools: { naming: options.naming } }));
	const settingsManager = SettingsManager.inMemory();
	const sessionManager = options.sm ?? SessionManager.inMemory(root);
	const skill = { name: "demo", description: "A demo skill", filePath: join(root, "SKILL.md"), baseDir: root, disableModelInvocation: false, sourceInfo: { path: root, source: "test", scope: "user", origin: "top-level" } };
	const loader = new DefaultResourceLoader({
		cwd: root, agentDir: join(root, "agent"), settingsManager,
		noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true,
		extensionFactories: [...(options.before ?? []), taskforce, ...(options.after ?? [])],
		...(options.skill ? { skillsOverride: () => ({ skills: [skill], diagnostics: [] }) } : {}),
	} as any);
	await loader.reload();
	const { session } = await createAgentSession({
		cwd: root, agentDir: join(root, "agent"), settingsManager, resourceLoader: loader, sessionManager, model, ...options.session,
	} as any);
	open.push(session);
	(session as any)._modelRuntime.hasConfiguredAuth = () => true;
	(session as any)._modelRuntime.checkAuth = async () => ({ source: "test" });
	const seen: Seen[] = [];
	const script: Call[][] = [];
	(session as any).agent.streamFunction = (current: any, context: any) => {
		const tools = getCurrentTools(context.messages);
		seen.push({
			prompt: getCurrentSystemPrompt(context.messages) ?? "",
			sections: getCurrentSystemMessage(context.messages)?.sections ?? {},
			system: JSON.stringify(context.messages.filter((m: any) => m.role === "system").map((m: any) => [m.content, m.sections])).replaceAll("\\n", "\n"),
			tools: tools.map((tool) => tool.name),
			schemas: Object.fromEntries(tools.map((tool) => [tool.name, tool.parameters])),
		});
		const calls = script.shift() ?? [];
		const stream = createAssistantMessageEventStream();
		const message = {
			role: "assistant", api: "synthetic", provider: "synthetic", model: current.id, timestamp: Date.now(),
			content: calls.length ? calls.map((call, index) => ({ type: "toolCall", id: `c${seen.length}-${index}`, ...call })) : [{ type: "text", text: "ok" }],
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: calls.length ? "toolUse" : "stop",
		} as any;
		queueMicrotask(() => stream.push({ type: "done", reason: message.stopReason, message }));
		return stream;
	};
	await session.bindExtensions((options.bindings ?? {}) as any);
	const run = async (...calls: Call[]) => {
		if (calls.length) script.push(calls);
		await session.prompt("go");
		return session.messages.filter((m: any) => m.role === "toolResult").slice(-calls.length || undefined)
			.map((m: any) => ({ error: m.isError, text: m.content.map((part: any) => part.text ?? "").join("") }));
	};
	return { session, sessionManager, seen, run };
}
