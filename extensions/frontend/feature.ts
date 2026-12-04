/**
 * §16. Child transcripts, asked for by agent id and answered by the parent.
 *
 * A frontend never receives a filesystem path. It names one direct child of the
 * session it is attached to; the producer resolves that child from its own
 * records, checks the file with the supervisor's existing containment rule, and
 * reads the child's active branch through Pi's own session manager. The answer
 * is bounded, newest rows kept in chronological order, so one large child cannot
 * flood the bridge.
 */

import { stat } from "node:fs/promises";

import { type ExtensionAPI, type ExtensionContext, SessionManager } from "@earendil-works/pi-coding-agent";

import type { AgentRecord } from "../agents/records.js";
import type { Taskforce } from "../runtime.js";
import {
	FRONTEND_TRANSCRIPT_REQUEST,
	FRONTEND_TRANSCRIPT_RESPONSE,
	TRANSCRIPT_MAX_BYTES,
	TRANSCRIPT_MAX_FILE_BYTES,
	TRANSCRIPT_MAX_ROWS,
	TRANSCRIPT_MAX_ROW_CHARS,
	type TranscriptRequest,
	type TranscriptResponse,
	type TranscriptRow,
	readTranscriptRequest,
} from "./contract.js";
import type { FrontendHost } from "./host.js";

export interface FrontendFeatureOptions {
	tf: Taskforce;
	host: FrontendHost;
}

export class FrontendFeature {
	private ctx: ExtensionContext | null = null;
	private sessionId: string | null = null;
	private unsubscribe: (() => void) | null = null;

	constructor(private readonly options: FrontendFeatureOptions) {}

	/** Called at factory time, before any session can answer a request. */
	start(pi: ExtensionAPI): void {
		if (this.unsubscribe) return;
		try {
			this.unsubscribe = pi.events.on(FRONTEND_TRANSCRIPT_REQUEST, (data) => {
				void this.answer(pi, data);
			});
		} catch {
			this.unsubscribe = null;
		}
	}

	bind(ctx: ExtensionContext): void {
		this.ctx = ctx;
		this.sessionId = ctx.sessionManager.getSessionId() ?? null;
	}

	reset(): void {
		this.ctx = null;
		this.sessionId = null;
	}

	dispose(): void {
		try {
			this.unsubscribe?.();
		} catch {
			// A closed bus is already gone.
		}
		this.unsubscribe = null;
		this.reset();
	}

	private async answer(pi: ExtensionAPI, data: unknown): Promise<void> {
		const request = readTranscriptRequest(data);
		if (!request) return;
		const ctx = this.ctx;
		if (!ctx || !this.sessionId || request.sessionId !== this.sessionId) return;
		// The registration owns this capability, and only its current instance
		// may read through this session.
		if (!this.options.host.matches(request.sessionId, request.frontendId)) return;
		if (!this.options.host.allows(request.sessionId, "transcript")) return;
		if (ctx.sessionManager.getSessionId() !== request.sessionId) return;

		let response: TranscriptResponse;
		try {
			response = await this.read(request);
		} catch {
			response = failure(request, "the transcript could not be read");
		}
		// The session may have been replaced while the file was read.
		if (!this.ctx || this.sessionId !== request.sessionId) return;
		if (!this.options.host.matches(request.sessionId, request.frontendId)) return;
		try {
			pi.events.emit(FRONTEND_TRANSCRIPT_RESPONSE, response);
		} catch {
			// A listener's failure is not the transcript's.
		}
	}

	private async read(request: TranscriptRequest): Promise<TranscriptResponse> {
		const tf = this.options.tf;
		if (!tf.isRoot) return failure(request, "only the session that owns a child can read it");
		const sessionId = this.sessionId;
		if (!sessionId) return failure(request, "the session has not started");
		const record = tf.children.get(request.agentId);
		if (!record) return failure(request, "this agent is not a child of this session");
		if (!owned(record, sessionId)) return failure(request, "this agent is not a child of this session");
		if (!record.sessionFile) return failure(request, "no transcript was recorded for this child");

		// The supervisor is the existing source of authority for containment:
		// the file must resolve inside this session's own subagents folder.
		const supervisor = tf.supervisor;
		if (!supervisor) return failure(request, "this session has no transcript folder");
		if (supervisor.transcriptProblem(record.sessionFile) !== null) {
			return failure(request, "the recorded transcript is not readable by this session");
		}

		let size: number;
		try {
			const info = await stat(record.sessionFile);
			if (!info.isFile()) return failure(request, "the recorded transcript is not a file");
			size = info.size;
		} catch {
			return failure(request, "the recorded transcript is not on disk");
		}
		if (size > TRANSCRIPT_MAX_FILE_BYTES) return failure(request, "the transcript is too large to read");

		let manager: SessionManager;
		try {
			manager = SessionManager.open(record.sessionFile);
		} catch {
			return failure(request, "the transcript is not a pi session");
		}
		let branch: readonly unknown[];
		try {
			// The active branch, not every line in the file: an abandoned branch
			// is not this child's conversation.
			branch = manager.getBranch();
		} catch {
			return failure(request, "the transcript could not be read");
		}

		const built = rowsOf(branch);
		const bounded = bound(built.rows);
		return {
			v: 1,
			frontendId: request.frontendId,
			sessionId: request.sessionId,
			requestId: request.requestId,
			agentId: request.agentId,
			ok: true,
			rows: bounded.rows,
			truncated: built.truncated || bounded.truncated,
		};
	}
}

function owned(record: AgentRecord, sessionId: string): boolean {
	return record.parentUuid === sessionId;
}

function failure(request: TranscriptRequest, reason: string): TranscriptResponse {
	return {
		v: 1,
		frontendId: request.frontendId,
		sessionId: request.sessionId,
		requestId: request.requestId,
		agentId: request.agentId,
		ok: false,
		reason,
	};
}

/** Message rows from the active branch, in the order the branch records them. */
function rowsOf(branch: readonly unknown[]): { rows: TranscriptRow[]; truncated: boolean } {
	const rows: TranscriptRow[] = [];
	let truncated = false;
	for (const item of branch) {
		if (!item || typeof item !== "object") continue;
		const entry = item as { type?: unknown; message?: unknown };
		if (entry.type !== "message" || !entry.message || typeof entry.message !== "object") continue;
		const message = entry.message as { role?: unknown; content?: unknown };
		const role = message.role;
		if (role !== "user" && role !== "assistant" && role !== "toolResult") continue;
		const content = Array.isArray(message.content)
			? message.content
			: typeof message.content === "string"
				? [{ type: "text", text: message.content }]
				: [];
		for (const block of content) {
			if (!block || typeof block !== "object") continue;
			const part = block as { type?: unknown; text?: unknown; name?: unknown };
			if (part.type === "text" && typeof part.text === "string" && part.text.length > 0) {
				const text = part.text.slice(0, TRANSCRIPT_MAX_ROW_CHARS);
				if (text.length < part.text.length) truncated = true;
				rows.push({ role, text });
			} else if (part.type === "toolCall" && typeof part.name === "string" && part.name.length > 0) {
				rows.push({ role, name: part.name.slice(0, 128), text: "" });
			}
		}
		// Keep a rolling tail, so a long transcript still answers with the newest
		// rows rather than the first rows the branch happened to contain.
		const keep = TRANSCRIPT_MAX_ROWS * 4;
		if (rows.length > keep) {
			rows.splice(0, rows.length - keep);
			truncated = true;
		}
	}
	return { rows, truncated };
}

/** Keep the newest rows that fit both bounds, in their original order. */
function bound(rows: TranscriptRow[]): { rows: TranscriptRow[]; truncated: boolean } {
	const kept: TranscriptRow[] = [];
	let bytes = 0;
	// Leave room for the envelope and punctuation inside the aggregate cap.
	const budget = TRANSCRIPT_MAX_BYTES - 4096;
	for (let index = rows.length - 1; index >= 0; index--) {
		const row = rows[index]!;
		const size = Buffer.byteLength(JSON.stringify(row));
		if (kept.length >= TRANSCRIPT_MAX_ROWS) return { rows: kept.reverse(), truncated: true };
		if (bytes + size > budget) return { rows: kept.reverse(), truncated: true };
		kept.push(row);
		bytes += size;
	}
	return { rows: kept.reverse(), truncated: false };
}
