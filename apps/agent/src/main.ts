import { mkdirSync } from "node:fs";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createNodePiImages } from "@earendil-works/pi-durable/images/pi-images/node";
import { createCodingTools } from "@earendil-works/pi-durable/tools";
import { ClaudePlan } from "./claude-plan.ts";
import { bundledClaude } from "./claude-session.ts";
import { FAUX_MODEL, scriptedModel } from "./faux.ts";
import { GitHub } from "./github.ts";
import { Keys } from "./keys.ts";
import { serve } from "./http.ts";
import { bounded } from "./images.ts";
import { Catalog } from "./models.ts";
import { ContextFiles } from "./context-files.ts";
import { prompt } from "./prompt.ts";
import { Sandboxes } from "./sandbox.ts";
import { Skills } from "./skills.ts";
import { subagents } from "./subagent.ts";
import { drain } from "./drain.ts";
import { SandboxJobs } from "./jobs.ts";
import { repoSnapshots } from "./repo-snapshots.ts";
import { threadStart } from "./thread-start.ts";
import { sandboxEnv, Threads } from "./threads.ts";
import { Usage } from "./usage.ts";

const DATA = process.env.DORF_DATA ?? "data";
const PORT = Number(process.env.DORF_PORT ?? 8091);
const IDLE_MS = Number(process.env.DORF_IDLE_MS ?? 5 * 60_000);
const WORKSPACE = process.env.DORF_WORKSPACE ?? "/workspace";
const MODEL = process.env.DORF_MODEL ?? "faux";
// A Thread that took longer to catch up from its repository's snapshot has a newer one built.
const SLOW_CATCH_UP_MS = Number(process.env.DORF_SLOW_CATCH_UP_MS ?? 10_000);
const OWNER = process.env.DORF_OWNER;
if (!OWNER) throw new Error("set DORF_OWNER to the login allowed to use this agent");
// The header the front sets to the caller's login: Tailscale's, or Cloudflare Access's verified email.
const OWNER_HEADER = (process.env.DORF_OWNER_HEADER ?? "tailscale-user-login").toLowerCase();
const CLAUDE = process.env.DORF_CLAUDE_BIN ?? bundledClaude();
const github = process.env.DORF_BROKER ? new GitHub(process.env.DORF_BROKER) : undefined;

const models = builtinModels();
const slash = MODEL.indexOf("/");
if (MODEL !== "faux" && slash < 1) throw new Error(`DORF_MODEL must be "faux" or "<provider>/<model>", not "${MODEL}"`);
const model = MODEL === "faux" ? FAUX_MODEL : { provider: MODEL.slice(0, slash), modelId: MODEL.slice(slash + 1) };
if (MODEL === "faux") models.setProvider(scriptedModel());
mkdirSync(DATA, { recursive: true });
const keys = process.env.DORF_KEYS ? new Keys(process.env.DORF_KEYS) : undefined;
// A keys service that does not answer leaves the question to Claude Code.
const connected = async () => ((await keys!.relay("GET", "/claude"))[1] as { connected?: string | null }).connected ?? null;
const claudePlan = new ClaudePlan(`${DATA}/claude`, CLAUDE, keys && (() => connected().catch(() => "")));
models.setProvider(claudePlan.provider);

const registry = createRegistry();
const sandboxes = new Sandboxes(process.env.DORF_GATE ?? "http://127.0.0.1:8080", process.env.DORF_TOKEN_FILE ?? "token", process.env.DORF_SANDBOX_PREFIX);
registry.install(prompt(WORKSPACE, github !== undefined));
registry.install(ContextFiles);
registry.install(Skills);
// One image policy: what `read` returns and what the owner attaches are both fitted to the Thread's model.
const images = bounded(await createNodePiImages());
registry.install(createCodingTools({ images }));
registry.install(SandboxJobs);
const catalog = new Catalog(models, model);
await catalog.refresh();
registry.install(subagents(catalog));
const snapshots = repoSnapshots(sandboxes, SLOW_CATCH_UP_MS);
registry.install(snapshots.extension);
const start = threadStart(sandboxes, snapshots);
registry.install(start.extension);
const harness = await Harness.open(
	await openNodeSqliteStorage(`${DATA}/agent.sqlite`),
	{
		models,
		registry,
		identity: { attribution: null },
		env: sandboxEnv(sandboxes, WORKSPACE),
		onReport: (report) => console.error(`pi ${report.kind}:`, report.error),
	},
	context,
);
harness.closed.then((end) => process.exit(end.kind === "failed" ? 1 : 0));
process.on("SIGTERM", () => harness.close(context));
// Owns the repository snapshot builds, which outlive the Thread that started them.
await harness.root(context);
harness.resume();

const threads = new Threads(
	harness,
	sandboxes,
	start.task,
	{
		model,
		thinkingLevel: catalog.thinking(model),
		cwd: WORKSPACE,
	},
	IDLE_MS,
	claudePlan,
);
start.holders = () => threads.holders();
await threads.open();
drain(sandboxes);
const usage = new Usage(`${DATA}/usage.sqlite`, () => sandboxes.usage());
usage.start();
serve(threads, catalog, github, keys, images, usage, OWNER, OWNER_HEADER, PORT);
console.log(`dorf agent on 127.0.0.1:${PORT}, model ${model.provider}/${model.modelId}`);
