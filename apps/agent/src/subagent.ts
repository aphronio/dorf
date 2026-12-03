import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
	AssistantEntry,
	type Conversation,
	type ConversationId,
	configure,
	defineDoc,
	defineEntry,
	defineExtension,
	defineSignal,
	defineTask,
	defineTool,
	type EntryId,
	type Extension,
	type Harness,
	InboxDoc,
	section,
	type SettledSubmissionRecord,
	SubmissionSettled,
	type TaskId,
	type Tx,
} from "@earendil-works/pi-durable";
import { obj, opt, str } from "@earendil-works/pi-schema";
import type { Catalog } from "./models.ts";
import { ThreadSandbox } from "./thread-sandbox.ts";

// Persistent subagents, after Pi's examples 22 (a registry and an anchor) and 43 (a call that parks until the answer).
// Each message to a subagent is work in the registry with a reporter, which its submission notifies when it settles.
// The reporter wakes the call that waits for the answer, which takes it; once the owner's message ended that wait, the
// reporter sends the answer to the Thread, unless a later call without a message waits for it again. After a stop,
// `placeStopped` takes it. `claims` names the call or reporter each answer went to, so each answer reaches the Thread
// once. Nothing waits in memory: calls and reporters park.
type Work = { requestId: string; message: string; reporter: TaskId; waiter?: TaskId };
// Wakes a parked call: under ANSWER once its answer settled, under OWNER once the owner sent a message.
const Wake = defineSignal({ name: "dorf.subagent-wake", version: 1, schema: obj({}) });
const ANSWER = "answer";
const OWNER = "owner";
const SETTLED = "settled";
type Subagent = { conversationId: ConversationId; reported: EntryId[]; claims?: Record<string, TaskId>; work?: Work[] };
// A subagent's answer in the Thread: the model reads its text, the page its author.
type Report = { name: string; failed?: true };
export const SubagentReport = defineEntry<Report>("dorf.subagent-report");
// Created with its Thread, so the page can follow it from the start: a watch never creates a document.
export const Subagents = defineDoc<{ agents: Record<string, Subagent> }>({
	checkpointWhen: () => false,
	kind: "dorf.subagents",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ agents: {} }),
});

export async function subagentsOf(harness: Harness, id: ConversationId): Promise<{ name: string; conversationId: ConversationId }[]> {
	const doc = await harness.snapshot(Subagents, id, BACKGROUND_CONTEXT);
	return Object.entries(doc?.agents ?? {}).map(([name, a]) => ({ name, conversationId: a.conversationId }));
}

// Owns a subagent's conversation so it outlives the Thread's runs; the Thread's stop and idle waits end at it.
const Anchor = defineTask<null, { phase: "done" }, null>({
	name: "dorf.subagent-anchor",
	version: 1,
	initial: () => ({ phase: "done" }),
	phases: {
		done: (_anchor, runtime, taskContext) => runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), taskContext),
	},
	abort: (_anchor, runtime, taskContext) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), taskContext),
});

// Pi coding agent's subagent cap: the head of the answer, with room for the notice.
const CAP = 50 * 1024;
function cap(text: string, name: string): string {
	const bytes = Buffer.byteLength(text);
	if (bytes <= CAP) return text;
	const head = Buffer.from(text).subarray(0, CAP - 256).toString().replace(/�$/, "");
	return `${head}\n\n[Answer truncated: ${bytes - Buffer.byteLength(head)} bytes omitted. The whole answer is in ${name}'s transcript.]`;
}

const own = <T>(record: Record<string, T>, key: string) => (Object.hasOwn(record, key) ? record[key] : undefined);
const live = async (tx: Tx, id: TaskId | undefined) => {
	const task = id === undefined ? undefined : await tx.task(id);
	return task !== undefined && task.state.status !== "terminal" && !task.abortRequested;
};

// Takes a settled answer for a call or reporter, or for none after a stop: its text, what became of it, or the failure.
type Taken = { text: string; isError?: true; entry?: EntryId };
const REPORTER = "dorf.subagent-reporter";
async function take(tx: Tx, agent: Subagent, name: string, settled: SettledSubmissionRecord, by: TaskId | undefined): Promise<Taken> {
	if (settled.status === "unanswered") return { text: `${name} ${settled.reason === "aborted" ? "was stopped" : `failed: ${settled.reason}`}.`, isError: true };
	if (settled.type !== "input") return { text: `${name} gave no answer.`, isError: true };
	const entry = settled.answer;
	const taker = own(agent.claims ?? {}, String(entry));
	const arrived = `${name}'s answer to this message already arrived as a message.`;
	if (taker !== undefined && taker !== by)
		return { text: (await tx.task(taker))?.kind === REPORTER ? arrived : `${name} answered this message together with another one, in the answer another call returned.` };
	if (taker === undefined && agent.reported.includes(entry)) return { text: arrived };
	const message = (await tx.entry(AssistantEntry, entry))?.model?.[0] as AssistantMessage | undefined;
	return { text: cap((message?.content ?? []).flatMap((c) => (c.type === "text" ? [c.text] : [])).join(""), name), entry };
}
// Written after any admission in the same commit, which must come before every write.
function keep(agent: Subagent, taken: Taken, by: TaskId | undefined, requestId: string): void {
	if (taken.entry !== undefined && !agent.reported.includes(taken.entry)) agent.reported.push(taken.entry);
	// Assigned, then written through the document's own copy: a write to the object assigned would be lost.
	if (taken.entry !== undefined && by !== undefined) {
		agent.claims ??= {};
		agent.claims[String(taken.entry)] = by;
	}
	agent.work = agent.work?.filter((w) => w.requestId !== requestId);
}

// Parks until its work's submission settles, then wakes the call waiting for the answer or, with none, sends the answer
// to the Thread.
type ReporterInput = { name: string; requestId: string };
const reportEntry = (name: string, failed?: true) => {
	const data: Report = { name };
	if (failed) data.failed = failed;
	return { kind: SubagentReport.kind, data };
};
const Reporter = defineTask<ReporterInput, { phase: "park" } | { phase: "settled" }, null>({
	name: REPORTER,
	version: 2,
	initial: () => ({ phase: "park" }),
	phases: {
		park: (_reporter, runtime, taskContext) =>
			runtime.commit(() => ({ status: "sleeping", checkpoint: { phase: "settled" }, signals: [SubmissionSettled.key(SETTLED)] }), taskContext),
		settled: async (reporter, runtime, taskContext) => {
			const { name, requestId } = reporter.input;
			const signal = await runtime.readSignal(SubmissionSettled, SETTLED, taskContext);
			const settled = (signal?.kind === "value" ? signal.value : undefined) as SettledSubmissionRecord;
			const thread = (await runtime.conversation(runtime.conversationId, taskContext))!;
			await runtime.commit(async (tx) => {
				const done = { status: "terminal", outcome: { status: "completed", result: null } } as const;
				const agent = (await tx.doc(Subagents, runtime.conversationId)).agents[name]!;
				const work = agent.work?.find((w) => w.requestId === requestId);
				if (work === undefined) return done;
				// The waiting call's own commit takes it; a stop ends that call, and `placeStopped` takes it.
				if (await live(tx, work.waiter)) {
					await tx.signal(work.waiter!, Wake, ANSWER, {});
					return done;
				}
				// One answer to several messages goes to a call that waits for one of them.
				if (await awaited(tx, agent, work, settled)) {
					keep(agent, { text: "" }, undefined, requestId);
					return done;
				}
				const taken = await take(tx, agent, name, settled, reporter.id);
				const stopped = settled.status === "unanswered" && settled.reason === "aborted";
				const shared = taken.entry === undefined && !taken.isError;
				if (!stopped && !shared) {
					const content = taken.isError ? `[subagent ${taken.text}]` : `[subagent ${name} answered] ${taken.text}`;
					// Kept through a stop, as the owner cannot take another agent's message back: the next message places it.
					await thread.admit(tx, {
						type: "input",
						content,
						entry: reportEntry(name, taken.isError),
						whenBusy: "steer",
						onAbort: "keep",
						requestId: `subagent-report:${reporter.id}`,
					});
				}
				keep(agent, taken, reporter.id, requestId);
				return done;
			}, taskContext);
		},
	},
	abort: (_reporter, runtime, taskContext) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), taskContext),
});

// After a stop ended every call and reporter: an answer that came before the stop and that none of them took goes into
// the Thread without starting a run; the rest of the stopped work is dropped.
export async function placeStopped(thread: Conversation, context: Context): Promise<void> {
	await thread.commit(async (tx) => {
		const state = await tx.doc(Subagents, thread.id);
		const ended: { agent: Subagent; name: string; requestId: string; taken: Taken }[] = [];
		for (const [name, agent] of Object.entries(state.agents))
			for (const { requestId, waiter, reporter } of agent.work ?? []) {
				if ((await live(tx, waiter)) || (await live(tx, reporter))) continue;
				const record = await tx.submissionByRequest(agent.conversationId, requestId);
				if (record?.status === "done" || record?.status === "unanswered") ended.push({ agent, name, requestId, taken: await take(tx, agent, name, record as SettledSubmissionRecord, undefined) });
			}
		for (const { name, requestId, taken } of ended) {
			if (taken.entry === undefined) continue;
			const model = [{ role: "user" as const, content: `[subagent ${name} answered] ${taken.text}`, timestamp: Date.now() }];
			await thread.admit(tx, { type: "write", entry: { ...reportEntry(name), model }, requestId: `subagent-stopped:${requestId}` });
		}
		for (const { agent, requestId, taken } of ended) keep(agent, taken, undefined, requestId);
	}, context);
}

// The owner's message ends every wait for a subagent, so it lands after this tool round. It runs in the commit after
// the one that admits the message, as a commit reads no table after its first write and both read the task table. A
// crash between the two leaves a call waiting for its answer, as before the owner wrote.
export async function endWaits(tx: Tx, thread: ConversationId): Promise<void> {
	for (const agent of Object.values((await tx.doc(Subagents, thread)).agents))
		for (const { waiter } of agent.work ?? []) if (await live(tx, waiter)) await tx.signal(waiter!, Wake, OWNER, {});
}
// A message the owner sent before a call began to wait: a subagent's report is an entry of its own kind.
const ownerQueued = async (tx: Tx, thread: ConversationId) =>
	(await tx.doc(InboxDoc, thread)).items.some((item) => item.mode !== "write" && item.entry?.kind !== SubagentReport.kind);
async function awaited(tx: Tx, agent: Subagent, work: Work, settled: SettledSubmissionRecord): Promise<boolean> {
	if (settled.status !== "done" || settled.type !== "input") return false;
	for (const other of agent.work ?? []) {
		if (other === work || !(await live(tx, other.waiter))) continue;
		const record = await tx.submissionByRequest(agent.conversationId, other.requestId);
		if (record?.status === "done" && record.type === "input" && record.answer === settled.answer) return true;
	}
	return false;
}
const isSettled = (record: { status: string } | undefined): record is SettledSubmissionRecord => record?.status === "done" || record?.status === "unanswered";

type Result = { output: { type: "text"; text: string }[]; isError?: boolean };
const result = ({ text, isError }: { text: string; isError?: boolean }) => {
	const out: Result = { output: [{ type: "text", text }] };
	if (isError) out.isError = isError;
	return out;
};
type Target = { conversationId: ConversationId; requestId: string; message: string; reporter: TaskId };

export function subagents(catalog: Catalog): Extension {
	const tool = defineTool({
		name: "subagent",
		description:
			"Send a message to a subagent and wait for its answer. A new name starts a subagent that works in this Thread's " +
			"machine and remembers its earlier messages; model (another offered model's id or name, e.g. a stronger one for " +
			"a hard question) applies only then. A message to a busy subagent steers its current work. Without a message, " +
			"waits for the answer it is working on. Calls in one answer run at once.",
		parameters: obj({ name: str(), message: opt(str()), model: opt(str()) }),
		// A rerun after a restart finds its target in its memo and the same submission by its request ID.
		replay: "safe",
		execute: async ({ name, message, model }, api, callContext) => {
			let target = await api.memo<Target>("target", callContext);
			if (api.wake !== undefined) return finish(target!);
			if (target === undefined) {
				const known = own((await api.snapshot(Subagents, api.conversationId, callContext))?.agents ?? {}, name);
				if (known === undefined && message === undefined) return result({ text: `No subagent named ${name}. Send it a message to start it.`, isError: true });
				// A subagent starts as a copy of the Thread's agent; a model asked for runs at the level nearest the Thread's.
				const choice = known === undefined && model !== undefined ? catalog.near(model, (await api.agent(callContext)).thinkingLevel) : {};
				const found = await api.commit(async (tx): Promise<Target | undefined> => {
					const state = await tx.doc(Subagents, api.conversationId);
					let agent = own(state.agents, name);
					if (agent === undefined) {
						const anchor = await tx.createTask(Anchor, null, { ownership: { kind: "conversation" }, background: true });
						const child = await tx.createConversation({ ownership: { kind: "task", taskId: anchor } });
						Object.assign(await tx.doc(ThreadSandbox, child.id), await tx.doc(ThreadSandbox, api.conversationId));
						await configure(tx, child.id, {
							extensions: { remove: [extension] },
							instructions: `You are the subagent "${name}". Answer the main agent's requests.`,
							...choice,
						});
						state.agents[name] = { conversationId: child.id, reported: [] };
						// Read back, so later writes go through the document's own copy.
						agent = state.agents[name]!;
					}
					const { conversationId } = agent;
					agent.work ??= [];
					const work = agent.work;
					let next: Work | undefined;
					if (message !== undefined) {
						const requestId = `subagent:${api.taskId}`;
						next = work.find((w) => w.requestId === requestId);
						if (next === undefined) {
							const reporter = await tx.createTask(Reporter, { name, requestId }, { ownership: { kind: "conversation" }, background: true });
							work.push((next = { requestId, message, reporter, waiter: api.taskId }));
						}
					} else {
						// Work this call took before a restart, else the newest work no call waits for.
						next = work.find((w) => w.waiter === api.taskId);
						for (let i = work.length - 1; next === undefined && i >= 0; i--) if (!(await live(tx, work[i]!.waiter))) next = work[i];
						if (next === undefined) return undefined;
						next.waiter = api.taskId;
					}
					return { conversationId, requestId: next.requestId, message: next.message, reporter: next.reporter };
				}, callContext);
				if (found === undefined) return result({ text: `${name} has no work waiting for an answer.` });
				// Kept, so a rerun waits for the same answer even after this call's last commit took it.
				target = await api.memo("target", found, callContext);
			}
			const { requestId, reporter } = target;
			const subagent = (await api.conversation(target.conversationId, callContext))!;
			await subagent.submit({ type: "input", content: target.message, whenBusy: "steer", requestId, notify: { taskId: reporter, key: SETTLED } }, callContext);
			// Parks unless the owner wrote before this call began to wait, or the answer it takes over already came.
			const now = await api.commit(async (tx) => (await ownerQueued(tx, api.conversationId)) || isSettled(await tx.submissionByRequest(target.conversationId, requestId)), callContext);
			if (now) return finish(target);
			return { kind: "sleep", signals: [Wake.key(ANSWER), Wake.key(OWNER)] };

			// Woken by the answer or the owner's message: takes the answer if it came, else leaves the work to its reporter.
			function finish({ conversationId, requestId }: Target) {
				return api.commit(async (tx) => {
					const settled = await tx.submissionByRequest(conversationId, requestId);
					const agent = (await tx.doc(Subagents, api.conversationId)).agents[name]!;
					if (!isSettled(settled)) {
						agent.work = (agent.work ?? []).map((w) => (w.requestId === requestId ? { requestId, message: w.message, reporter: w.reporter } : w));
						return result({ text: `Stopped waiting because the owner sent a message. ${name} is still working; its answer will arrive as a message.` });
					}
					const taken = await take(tx, agent, name, settled, api.taskId);
					keep(agent, taken, api.taskId, requestId);
					return result(taken);
				}, callContext);
			}
		},
	});
	// The task definitions come with the extension, so reporters resume after a restart.
	const extension: Extension = defineExtension({
		name: "subagent",
		tasks: [Anchor, Reporter],
		tools: [tool],
		sections: [section("subagent_models", () => `Models you can give a subagent: ${catalog.offered()}.`)],
	});
	return extension;
}
