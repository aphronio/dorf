// The Server page's history: every minute, what each machine uses and how many Sandboxes are awake, read from the
// gate and kept for a week in its own SQLite file beside Pi's. A reading that fails leaves a gap.
import { DatabaseSync } from "node:sqlite";

export type Machine = { name: string; type?: string; sandboxes: boolean; cpu: { used: number | null; total: number }; memory: { used: number | null; total: number } };
export type Reading = { machines: Machine[]; sandboxes: { name: string; state: string }[] };
// One point of a chart: each machine's CPU and memory in percent of what it has, and the Sandboxes awake at most.
export type History = { from: number; to: number; step: number; points: Point[] };
export type Point = { t: number; machines: Record<string, { cpu: number | null; memory: number | null }>; awake: number };

const HOUR = 3_600_000;
export const RANGES = { "24h": 24 * HOUR, "7d": 7 * 24 * HOUR };
export type Range = keyof typeof RANGES;
export const isRange = (r: string): r is Range => Object.hasOwn(RANGES, r);
const KEEP_MS = RANGES["7d"];
const POINTS = 288;

type Stored = { m: Record<string, [number | null, number | null]>; a: number };
const percent = (part: { used: number | null; total: number }) => (part.used === null || !part.total ? null : Math.round((part.used / part.total) * 1000) / 10);

export class Usage {
	readonly #db: DatabaseSync;
	readonly #read: () => Promise<Reading>;

	constructor(file: string, read: () => Promise<Reading>) {
		this.#db = new DatabaseSync(file);
		this.#db.exec("CREATE TABLE IF NOT EXISTS sample (t INTEGER PRIMARY KEY, data TEXT NOT NULL)");
		this.#read = read;
	}

	// What the gate reads now.
	now(): Promise<Reading> {
		return this.#read();
	}

	start(everyMs = 60_000): void {
		const tick = () =>
			void this.#read().then(
				(reading) => this.record(Date.now(), reading),
				(e: Error) => console.error(`usage: ${e.message}`),
			);
		tick();
		setInterval(tick, everyMs).unref();
	}

	record(t: number, reading: Reading): void {
		const data: Stored = {
			m: Object.fromEntries(reading.machines.map((m) => [m.name, [percent(m.cpu), percent(m.memory)]])),
			a: reading.sandboxes.filter((s) => s.state === "running").length,
		};
		this.#db.prepare("INSERT OR REPLACE INTO sample (t, data) VALUES (?, ?)").run(t, JSON.stringify(data));
		this.#db.prepare("DELETE FROM sample WHERE t < ?").run(t - KEEP_MS);
	}

	// The range in up to POINTS buckets: machine use averaged, Sandboxes awake at their peak, so a short burst shows.
	history(rangeMs: number, now = Date.now()): History {
		const from = now - rangeMs;
		const step = rangeMs / POINTS;
		const rows = this.#db.prepare("SELECT t, data FROM sample WHERE t >= ? ORDER BY t").all(from) as { t: number; data: string }[];
		const buckets = new Map<number, { t: number; sums: Map<string, [number, number, number, number]>; awake: number }>();
		for (const row of rows) {
			const i = Math.floor((row.t - from) / step);
			const data = JSON.parse(row.data) as Stored;
			const bucket = buckets.get(i) ?? { t: from + (i + 0.5) * step, sums: new Map(), awake: 0 };
			buckets.set(i, bucket);
			bucket.awake = Math.max(bucket.awake, data.a);
			for (const [name, [cpu, memory]] of Object.entries(data.m)) {
				const sum = bucket.sums.get(name) ?? [0, 0, 0, 0];
				if (cpu !== null) {
					sum[0] += cpu;
					sum[1]++;
				}
				if (memory !== null) {
					sum[2] += memory;
					sum[3]++;
				}
				bucket.sums.set(name, sum);
			}
		}
		const points = [...buckets.values()].map(({ t, sums, awake }) => ({
			t: Math.round(t),
			awake,
			machines: Object.fromEntries([...sums].map(([name, [cpu, nc, memory, nm]]) => [name, { cpu: nc ? Math.round((cpu / nc) * 10) / 10 : null, memory: nm ? Math.round((memory / nm) * 10) / 10 : null }])),
		}));
		return { from, to: now, step, points };
	}
}
