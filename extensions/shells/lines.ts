/**
 * §17. A monitor's output, as events. Lines that arrive together are one event,
 * and a command that prints without end is held back, so it cannot fill the
 * model's context.
 */

const LINE_CHARS = 500;
const EVENT_CHARS = 3000;
const BUFFER_CHARS = 1024 * 1024;
const BATCH_MS = 200;
/** Events a monitor can send at once, and how long it takes to earn another. */
const BURST = 10;
const REFILL_MS = 2000;
/** Held back for this long without a pause: the filter is wrong, so the monitor ends. */
const FLOOD_MS = 30_000;

export interface EventSink {
	event: (text: string) => void;
	/** The command has printed too much for too long. */
	flood: (suppressed: number) => void;
}

export class LineEvents {
	sent = 0;
	private readonly decoder = new TextDecoder();
	private partial = "";
	private lines: string[] = [];
	private timer: ReturnType<typeof setTimeout> | null = null;
	private tokens = BURST;
	private refilledAt = Date.now();
	private suppressed = 0;
	private flood: { since: number; count: number } | null = null;

	constructor(private readonly sink: EventSink) {}

	push(data: Buffer): void {
		const parts = (this.partial + this.decoder.decode(data, { stream: true })).split("\n");
		this.partial = parts.pop()!.slice(0, BUFFER_CHARS);
		for (const line of parts) this.add(line);
		if (this.lines.length > 0) this.timer ??= setTimeout(() => this.flush(), BATCH_MS);
	}

	/** The command has ended: what is left goes out now. */
	end(): void {
		this.add(this.partial + this.decoder.decode());
		this.partial = "";
		this.flush();
	}

	private add(line: string): void {
		const text = line.trimEnd();
		if (text) this.lines.push(text.length > LINE_CHARS ? `${text.slice(0, LINE_CHARS)}...(truncated)` : text);
	}

	private flush(): void {
		if (this.timer) clearTimeout(this.timer);
		this.timer = null;
		if (this.lines.length === 0) return;
		const joined = this.lines.join("\n");
		this.lines = [];
		const now = Date.now();
		const earned = Math.floor((now - this.refilledAt) / REFILL_MS);
		if (earned > 0) {
			this.tokens = Math.min(BURST, this.tokens + earned);
			this.refilledAt += earned * REFILL_MS;
		}
		// A full bucket means it has been quiet, so an earlier burst is forgotten.
		if (this.tokens === BURST) this.flood = null;
		if (this.tokens === 0) {
			this.suppressed++;
			this.flood ??= { since: now, count: 0 };
			this.flood.count++;
			if (now - this.flood.since >= FLOOD_MS) this.sink.flood(this.flood.count);
			return;
		}
		this.tokens--;
		const held = this.suppressed > 0 ? `[${this.suppressed} events left out: the output came too fast]\n` : "";
		this.suppressed = 0;
		this.sent++;
		this.sink.event(held + (joined.length > EVENT_CHARS ? `${joined.slice(0, EVENT_CHARS)}\n...(truncated)` : joined));
	}
}
