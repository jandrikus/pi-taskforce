/**
 * §16. Which frontend, if any, is attached to this session.
 *
 * Registration is scoped to one session and one adapter instance. A replacement
 * registration supersedes the old instance, and an unregister for the old id can
 * never remove the new one. The host emits `registered` only once the producer
 * has bound its own session, so load order between the two extensions does not
 * decide whether a frontend works.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import {
	type FrontendCapability,
	FRONTEND_REGISTER,
	FRONTEND_REGISTERED,
	FRONTEND_UNREGISTER,
	type FrontendRegister,
	type FrontendRegistered,
	type FrontendUnregister,
	readRegister,
	readUnregister,
} from "./contract.js";

export type FrontendLossReason = "replaced" | "unregistered" | "session";

export interface FrontendLoss {
	frontendId: string;
	sessionId: string;
	reason: FrontendLossReason;
	/** Set for an explicit unregister; `shutdown` forbids a dialog fallback. */
	unregisterReason?: FrontendUnregister["reason"];
}

type RegisteredListener = (registration: FrontendRegister) => void;
type LostListener = (loss: FrontendLoss) => void;

export class FrontendHost {
	private current: FrontendRegister | null = null;
	/** A registration that arrived before this producer bound its session. */
	private pending: FrontendRegister | null = null;
	private sessionId: string | null = null;
	private unsubscribe: (() => void) | null = null;
	private readonly registered = new Set<RegisteredListener>();
	private readonly lost = new Set<LostListener>();

	constructor(private readonly pi: ExtensionAPI) {}

	/** Called at factory time, before any session can start. */
	start(): void {
		if (this.unsubscribe) return;
		try {
			const offRegister = this.pi.events.on(FRONTEND_REGISTER, (data) => this.accept(data));
			const offUnregister = this.pi.events.on(FRONTEND_UNREGISTER, (data) => this.revoke(data));
			this.unsubscribe = () => {
				offRegister();
				offUnregister();
			};
		} catch {
			// An older pi without a shared event bus has no frontend to negotiate.
			this.unsubscribe = null;
		}
	}

	/**
	 * The session this process currently shows. A registration for any other
	 * session is ignored, so a stale adapter cannot drive this one.
	 */
	bind(sessionId: string | null): void {
		if (this.sessionId === sessionId) return;
		const previous = this.current;
		this.sessionId = sessionId;
		this.current = null;
		if (previous) this.notifyLost(previous, "session");
		if (!sessionId || !this.pending) return;
		const pending = this.pending;
		this.pending = null;
		if (pending.sessionId !== sessionId) return;
		this.current = pending;
		this.ack(pending);
	}

	/** The current registration for this session, when it is still attached. */
	currentFor(sessionId: string | null): FrontendRegister | null {
		if (!sessionId || !this.current || this.current.sessionId !== sessionId) return null;
		return this.current;
	}

	allows(sessionId: string | null, capability: FrontendCapability): boolean {
		return this.currentFor(sessionId)?.capabilities.includes(capability) === true;
	}

	/** A request or callback from an old adapter instance must not be honoured. */
	matches(sessionId: string | null, frontendId: string): boolean {
		return this.currentFor(sessionId)?.frontendId === frontendId;
	}

	onRegistered(listener: RegisteredListener): () => void {
		this.registered.add(listener);
		return () => this.registered.delete(listener);
	}

	onLost(listener: LostListener): () => void {
		this.lost.add(listener);
		return () => this.lost.delete(listener);
	}

	/** A session change starts clean; pending asks are settled by the broker. */
	reset(): void {
		const previous = this.current;
		this.current = null;
		this.pending = null;
		this.sessionId = null;
		if (previous) this.notifyLost(previous, "session");
	}

	dispose(): void {
		try {
			this.unsubscribe?.();
		} catch {
			// A closed bus is already gone.
		}
		this.unsubscribe = null;
		// Reset before dropping the listeners: a pending headless ask must learn
		// that its session is gone and settle as cancelled, not wait forever.
		this.reset();
		this.registered.clear();
		this.lost.clear();
	}

	private accept(data: unknown): void {
		const registration = readRegister(data);
		if (!registration) return;
		// A registration for another session is not this process's to answer.
		if (this.sessionId !== null && registration.sessionId !== this.sessionId) return;
		if (this.sessionId === null) {
			// Bound later: binding decides whether this session is ours.
			this.pending = registration;
			return;
		}
		if (this.current && this.current.frontendId !== registration.frontendId) {
			// A replacement clears the old presentation. The old callback stays
			// bound to its own id and is refused from now on.
			this.notifyLost(this.current, "replaced");
		}
		this.current = registration;
		this.ack(registration);
	}

	private revoke(data: unknown): void {
		const unregister = readUnregister(data);
		if (!unregister) return;
		if (this.pending?.frontendId === unregister.frontendId && this.pending.sessionId === unregister.sessionId) {
			this.pending = null;
		}
		const current = this.current;
		// An old instance cannot revoke the registration that replaced it.
		if (!current || current.frontendId !== unregister.frontendId || current.sessionId !== unregister.sessionId) return;
		this.current = null;
		this.notifyLost(current, "unregistered", unregister.reason);
	}

	private ack(registration: FrontendRegister): void {
		const payload: FrontendRegistered = {
			v: 1,
			frontendId: registration.frontendId,
			sessionId: registration.sessionId,
			capabilities: [...registration.capabilities],
		};
		this.emit(FRONTEND_REGISTERED, payload);
		for (const listener of this.registered) {
			try {
				listener(registration);
			} catch {
				// A listener's failure is not the registration's.
			}
		}
	}

	private notifyLost(registration: FrontendRegister, reason: FrontendLossReason, unregisterReason?: FrontendUnregister["reason"]): void {
		const loss: FrontendLoss = {
			frontendId: registration.frontendId,
			sessionId: registration.sessionId,
			reason,
			...(unregisterReason ? { unregisterReason } : {}),
		};
		for (const listener of this.lost) {
			try {
				listener(loss);
			} catch {
				// A listener's failure is not the removal's.
			}
		}
	}

	private emit(channel: string, data: unknown): void {
		try {
			this.pi.events?.emit(channel, data);
		} catch {
			// A listener's failure is not the registration's.
		}
	}
}
