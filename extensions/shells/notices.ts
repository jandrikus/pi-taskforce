/**
 * §17. Messages from background shells to the model.
 *
 * Pi can drop a queued message, for example when the user presses Escape, so a
 * notice is kept here until it is in the transcript.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export const SHELL_MESSAGE = "pi-taskforce-shell";

export class Notices {
	private readonly waiting = new Map<number, { content: string; details: Record<string, unknown>; resent: boolean }>();
	private next = 1;
	private wake: (() => void) | null = null;

	constructor(private readonly pi: Pick<ExtensionAPI, "sendMessage">) {}

	get pending(): boolean {
		return this.waiting.size > 0;
	}

	add(content: string, details: Record<string, unknown> = {}): void {
		const notice = this.next++;
		this.waiting.set(notice, { content, details, resent: false });
		this.send(content, { ...details, notices: [notice] }, true);
		this.wake?.();
	}

	/** A message reached the transcript. */
	delivered(details: unknown): void {
		const notices = (details as { notices?: unknown } | undefined)?.notices;
		if (Array.isArray(notices)) for (const notice of notices) this.waiting.delete(notice);
	}

	/**
	 * Pi has stopped. What it no longer holds is sent again, as one message, so it
	 * starts one run. An abort was the user's wish to stop, and a run that failed
	 * before it took the message would fail again: neither starts another.
	 */
	settled(aborted: boolean, ctx: Pick<ExtensionContext, "hasPendingMessages">): void {
		if (this.waiting.size === 0 || ctx.hasPendingMessages()) return;
		const lost = [...this.waiting.values()];
		const trigger = !aborted && lost.some((notice) => !notice.resent);
		const notices = [...this.waiting.keys()];
		for (const notice of lost) notice.resent = true;
		if (!trigger) this.waiting.clear();
		const details = lost.length === 1 ? lost[0]!.details : {};
		this.send(lost.map((notice) => notice.content).join("\n\n"), { ...details, notices }, trigger);
	}

	/** Until there is a notice, or `idle` says there is nothing left to wait for. */
	async wait(idle: () => boolean): Promise<void> {
		while (!this.pending && !idle()) {
			await new Promise<void>((resolve) => {
				const timer = setTimeout(resolve, 250);
				this.wake = () => {
					clearTimeout(timer);
					resolve();
				};
			});
			this.wake = null;
		}
	}

	private send(content: string, details: Record<string, unknown>, triggerTurn: boolean): void {
		this.pi.sendMessage(
			{ customType: SHELL_MESSAGE, content, display: true, details },
			triggerTurn ? { deliverAs: "steer", triggerTurn } : { triggerTurn },
		);
	}
}
