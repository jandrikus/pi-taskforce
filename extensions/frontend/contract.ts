/**
 * §16. The optional, versioned frontend contract.
 *
 * A frontend such as Rune runs as an extension inside the same Pi process. It
 * opts in on the shared event bus before it claims any surface; pi-taskforce
 * never guesses that a frontend is there. Everything on the bus is JSON-safe
 * except the `ask:open.answer` callback, which never crosses a serialization
 * boundary and stays the single settlement path owned by the broker.
 *
 *   taskforce:frontend:register             FrontendRegister     adapter -> producer
 *   taskforce:frontend:registered           FrontendRegistered   producer -> adapter
 *   taskforce:frontend:unregister           FrontendUnregister   adapter -> producer
 *   taskforce:frontend:withdraw             FrontendWithdraw     producer -> adapter
 *   taskforce:frontend:transcript:request   TranscriptRequest    adapter -> producer
 *   taskforce:frontend:transcript:response  TranscriptResponse   producer -> adapter
 *
 * This module is the contract: it is the only place the names and shapes are
 * defined, and `tests/fixtures/frontend-contract.v1.json` publishes the same
 * envelopes for the other side to build against.
 */

export const FRONTEND_VERSION = 1 as const;

export const FRONTEND_REGISTER = "taskforce:frontend:register";
export const FRONTEND_REGISTERED = "taskforce:frontend:registered";
export const FRONTEND_UNREGISTER = "taskforce:frontend:unregister";
export const FRONTEND_WITHDRAW = "taskforce:frontend:withdraw";
export const FRONTEND_TRANSCRIPT_REQUEST = "taskforce:frontend:transcript:request";
export const FRONTEND_TRANSCRIPT_RESPONSE = "taskforce:frontend:transcript:response";

export type FrontendCapability = "ask" | "transcript";

const CAPABILITIES: readonly FrontendCapability[] = ["ask", "transcript"];

/** Adapter -> producer, once at session start. */
export interface FrontendRegister {
	v: typeof FRONTEND_VERSION;
	/** Stable for one loaded adapter instance; a replacement picks a new one. */
	frontendId: string;
	/** The Pi session this adapter bound to. */
	sessionId: string;
	capabilities: FrontendCapability[];
}

/** Producer -> adapter. Only the accepted subset is returned. */
export interface FrontendRegistered {
	v: typeof FRONTEND_VERSION;
	frontendId: string;
	sessionId: string;
	capabilities: FrontendCapability[];
}

/**
 * Adapter -> producer, at the end of the adapter's own session shutdown.
 * `shutdown` means Pi is going away, so the pending ask must not be re-routed
 * into sequential dialogs. A reload or detached adapter may be re-routed.
 */
export interface FrontendUnregister {
	v: typeof FRONTEND_VERSION;
	frontendId: string;
	sessionId: string;
	reason?: "shutdown" | "reload" | "detached";
}

/**
 * Producer -> adapter. Drop these cards; this is presentation only. The ask is
 * still pending and no outcome is being claimed. It is sent when a registration
 * is replaced or removed, never as an answer.
 */
export interface FrontendWithdraw {
	v: typeof FRONTEND_VERSION;
	frontendId: string;
	sessionId: string;
	askIds: string[];
}

export interface TranscriptRequest {
	v: typeof FRONTEND_VERSION;
	frontendId: string;
	sessionId: string;
	requestId: string;
	agentId: string;
}

export interface TranscriptRow {
	role: "user" | "assistant" | "toolResult";
	text: string;
	/** The tool name for an assistant tool call; absent for text. */
	name?: string;
}

export type TranscriptResponse =
	| {
			v: typeof FRONTEND_VERSION;
			frontendId: string;
			sessionId: string;
			requestId: string;
			agentId: string;
			ok: true;
			rows: TranscriptRow[];
			/** Rows were dropped or a row was shortened by the response bound. */
			truncated: boolean;
	  }
	| {
			v: typeof FRONTEND_VERSION;
			frontendId: string;
			sessionId: string;
			requestId: string;
			agentId: string;
			ok: false;
			reason: string;
	  };

/** Bounds for one transcript answer. The aggregate is measured on the wire. */
export const TRANSCRIPT_MAX_FILE_BYTES = 32 * 1024 * 1024;
export const TRANSCRIPT_MAX_ROWS = 200;
export const TRANSCRIPT_MAX_ROW_CHARS = 8_000;
export const TRANSCRIPT_MAX_BYTES = 512 * 1024;

export function isCapability(value: unknown): value is FrontendCapability {
	return typeof value === "string" && (CAPABILITIES as readonly string[]).includes(value);
}

function record(value: unknown): Record<string, unknown> | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	return value as Record<string, unknown>;
}

function shortString(value: unknown, max = 128): string | null {
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	return trimmed.length > 0 && trimmed.length <= max ? trimmed : null;
}

/** Reads a registration, or null when it is not one this producer supports. */
export function readRegister(data: unknown): FrontendRegister | null {
	const raw = record(data);
	if (!raw || raw.v !== FRONTEND_VERSION) return null;
	const frontendId = shortString(raw.frontendId);
	const sessionId = shortString(raw.sessionId, 512);
	if (!frontendId || !sessionId || !Array.isArray(raw.capabilities)) return null;
	const capabilities = [...new Set(raw.capabilities.filter(isCapability))];
	return { v: FRONTEND_VERSION, frontendId, sessionId, capabilities };
}

export function readUnregister(data: unknown): FrontendUnregister | null {
	const raw = record(data);
	if (!raw || raw.v !== FRONTEND_VERSION) return null;
	const frontendId = shortString(raw.frontendId);
	const sessionId = shortString(raw.sessionId, 512);
	if (!frontendId || !sessionId) return null;
	const reason =
		raw.reason === "shutdown" || raw.reason === "reload" || raw.reason === "detached" ? raw.reason : undefined;
	return { v: FRONTEND_VERSION, frontendId, sessionId, ...(reason ? { reason } : {}) };
}

export function readTranscriptRequest(data: unknown): TranscriptRequest | null {
	const raw = record(data);
	if (!raw || raw.v !== FRONTEND_VERSION) return null;
	const frontendId = shortString(raw.frontendId);
	const sessionId = shortString(raw.sessionId, 512);
	const requestId = shortString(raw.requestId, 256);
	const agentId = shortString(raw.agentId, 256);
	if (!frontendId || !sessionId || !requestId || !agentId) return null;
	return { v: FRONTEND_VERSION, frontendId, sessionId, requestId, agentId };
}
