// End to end: a real pi RPC session driven by a scripted mock LLM.
//
//   pnpm run test:e2e      (offline: no model, no network beyond loopback)
//
// The unit suite (extension.test.mjs) drives the extension through a fake pi
// API. What it cannot prove is that the real wiring fires: that pi actually
// invokes the tool_call handler and surfaces the block to the model, that a
// scheduled wake-up really starts a new turn in a live session, that the
// liveness provider is registered in the host registry, and that an overdue
// wake-up replays when a killed session is reopened. Those are this file's
// five cases. The mock LLM makes the model deterministic: the script queue
// must be consumed exactly as written, so "no extra turn happened" is an
// assertion, not an eyeball.
//
// Boot shape follows pi-subagents-extend's harness: isolated agent dir under
// $HOME (project extensions load only in trusted dirs), models.json pointing
// provider "mock" at the scripted server, the extension loaded with -e from
// src (no build step), and all PI_*/HERDR_* env stripped from the child so it
// cannot attach to the caller's session.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { RpcClient } from "@earendil-works/pi-coding-agent";
import type { JsonAgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { startMockLlm } from "./mock-llm.ts";
import type { MockLlm, Scripted } from "./mock-llm.ts";

const PKG_DIR = fileURLToPath(new URL("..", import.meta.url));
const EXT = join(PKG_DIR, "src", "index.ts");
const SDK_ENTRY = import.meta.resolve("@earendil-works/pi-coding-agent");
const PI_CLI = join(dirname(fileURLToPath(SDK_ENTRY)), "cli.js");
const TIMEOUT_MS = Number(process.env.PI_E2E_TIMEOUT_MS ?? 60_000);
const KEEP = process.env.PI_E2E_KEEP === "1";
const LIVENESS_KEY = Symbol.for("@agegr/pi-web/session-liveness/v1");

/** Scratch under $HOME: tmp elsewhere can fall outside pi's trust roots. */
function scratch(prefix: string): string {
	return mkdtempSync(join(homedir(), "tmp", prefix));
}

interface Booted {
	client: RpcClient;
	mock: MockLlm;
	project: string;
	agentDir: string;
	/** Every event the session emitted, appended live so an idle wake-up is observable. */
	events: JsonAgentSessionEvent[];
	unsubscribe: () => void;
}

/** A fresh pi session (or a reopened one, when sessionFile is given) on the mock model. */
async function boot(steps: Scripted[], opts: { sessionFile?: string; sessionDir?: string; withExtension?: boolean } = {}): Promise<Booted> {
	const mock = await startMockLlm({ steps });
	const project = scratch("pi-wake-e2e-project-");
	const agentDir = scratch("pi-wake-e2e-agent-");
	writeFileSync(
		join(agentDir, "models.json"),
		JSON.stringify(
			{
				providers: {
					mock: {
						baseUrl: mock.url,
						api: "openai-completions",
						apiKey: "mock-key",
						models: [{ id: "mock-1", contextWindow: 128_000, maxTokens: 8192 }],
					},
				},
			},
			null,
			2,
		),
	);

	const env: Record<string, string | undefined> = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (key.startsWith("PI_") || key.startsWith("HERDR_")) {
			env[key] = undefined; // see pi-subagents-extend harness: must suppress, not omit
			continue;
		}
		if (value !== undefined) env[key] = value;
	}
	env.PI_CODING_AGENT_DIR = agentDir;

	const args: string[] = [];
	if (opts.sessionFile) args.push("--session", opts.sessionFile);
	else if (opts.sessionDir) args.push("--session-dir", opts.sessionDir);
	else args.push("--no-session");
	if (opts.withExtension !== false) args.push("-e", EXT);
	for (const extra of (process.env.PI_WAKE_E2E_EXTRA_EXTENSIONS ?? "").split(":").filter(Boolean)) args.push("-e", extra);

	const client = new RpcClient({ cwd: project, cliPath: PI_CLI, provider: "mock", model: "mock-1", env, args });
	const events: JsonAgentSessionEvent[] = [];
	const unsubscribe = client.onEvent((event) => events.push(event));
	await client.start();
	return { client, mock, project, agentDir, events, unsubscribe };
}

async function teardown(booted: Booted | undefined): Promise<void> {
	if (!booted) return;
	booted.unsubscribe();
	await booted.client.stop().catch(() => undefined);
	await booted.mock.stop().catch(() => undefined);
	if (!KEEP) {
		rmSync(booted.project, { recursive: true, force: true });
		rmSync(booted.agentDir, { recursive: true, force: true });
	}
}

type Part = { type?: string; text?: string };
type Msg = { role?: string; toolName?: string; content?: Part[] | string };

function msgText(message: Msg | undefined): string {
	if (!message) return "";
	const content = message.content;
	return (Array.isArray(content) ? content : []).map((part) => (typeof part?.text === "string" ? part.text : "")).join("\n");
}

function toolResults(events: JsonAgentSessionEvent[]): { tool?: string; text: string }[] {
	const out: { tool?: string; text: string }[] = [];
	for (const event of events) {
		if (event.type !== "message_end") continue;
		const message = (event as { message?: Msg }).message;
		if (message?.role !== "toolResult") continue;
		out.push({ tool: message.toolName, text: msgText(message) });
	}
	return out;
}

function assistantTexts(events: JsonAgentSessionEvent[]): string[] {
	const out: string[] = [];
	for (const event of events) {
		if (event.type !== "message_end") continue;
		const message = (event as { message?: Msg }).message;
		if (message?.role !== "assistant") continue;
		out.push(msgText(message));
	}
	return out;
}

/** The scripted model echoes the latest tool result back as its reply text. */
function echoLastToolResult(messages: unknown[]): { text: string } {
	let last = "";
	for (const message of messages) {
		if (typeof message === "object" && message !== null && (message as { role?: string }).role === "tool") {
			last = String((message as { content?: unknown }).content ?? "");
		}
	}
	return { text: last };
}

async function waitFor(predicate: () => boolean, what: string, timeoutMs = TIMEOUT_MS): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await delay(50);
	}
	throw new Error(`timed out waiting for ${what}`);
}

console.log("pi-wake e2e");

// 1. A bash `sleep` is refused in the real session, and the model receives the
// reason naming wake_up. The scripted model echoes what it received, so the
// refusal text in the transcript is the evidence — not our own handler's return.
{
	let booted: Booted | undefined;
	try {
		booted = await boot([
			{ calls: [{ name: "bash", args: { command: "sleep 5" } }] },
			(message) => echoLastToolResult(message),
		]);
		await booted.client.promptAndWait("Wait 5 seconds for me.", undefined, TIMEOUT_MS);
		const results = toolResults(booted.events);
		assert.equal(results.length, 1, `one tool result expected, got ${JSON.stringify(results)}`);
		assert.match(results[0].text, /sleep/, "the refusal names sleep");
		assert.match(results[0].text, /wake_up/, "the refusal points at wake_up");
		assert.equal(booted.mock.consumed, 2, "exactly the scripted turns ran");
		console.log("  ok   bash sleep 在真会话里被拦，拒绝理由（指向 wake_up）真的送达模型");
	} finally {
		await teardown(booted);
	}
}

// 2. A scheduled wake-up starts a new turn by itself while the session sits idle.
{
	let booted: Booted | undefined;
	try {
		booted = await boot([
			{ calls: [{ name: "wake_up", args: { action: "schedule", after: "300ms", prompt: "E2E-WAKE-MARKER" } }] },
			{ text: "scheduled" },
			{ text: "woken" },
		]);
		await booted.client.promptAndWait("Schedule a wake-up in 300ms with the instruction E2E-WAKE-MARKER.", undefined, TIMEOUT_MS);
		assert.equal(booted.mock.consumed, 2, "the schedule turn consumed its two scripted steps");

		await waitFor(() => booted!.mock.consumed >= 3, "the wake-up turn to run");
		const texts = assistantTexts(booted.events);
		assert.ok(texts.includes("woken"), `the idle wake-up turn ran its scripted reply; saw ${JSON.stringify(texts)}`);
		const requestsAfter = JSON.stringify(booted.mock.requests.at(-1));
		assert.match(requestsAfter, /E2E-WAKE-MARKER/, "the waking request carries the scheduled instruction");
		assert.match(requestsAfter, /Scheduled wake-up/, "the waking request is marked as a scheduled wake-up");
		await delay(300);
		assert.equal(booted.mock.consumed, 3, "no further turn fired");
		console.log("  ok   到点自唤醒：空闲会话里定时器真的开了一轮，指令原文送达");
	} finally {
		await teardown(booted);
	}
}
// 3. While a wake-up is pending, the session liveness registry says active —
// the registration the idle-evicting host (Orca) reads before stopping pi.
// The registry lives in the pi process, so a tiny observer extension polls it
// the way Orca does and writes the verdict to a file the test reads.
{
	const OBSERVER = `
import { writeFileSync } from "node:fs";
export default function (pi) {
	pi.on("session_start", async (_event, ctx) => {
		const file = process.env.WAKE_E2E_LIVENESS_FILE;
		if (!file) return;
		const key = Symbol.for("@agegr/pi-web/session-liveness/v1");
		const timer = setInterval(() => {
			try {
				const registry = globalThis[key];
				const sessionId = ctx.sessionManager.getSessionId();
				const active = registry?.hasActiveProvider?.({ sessionId }) ?? null;
				writeFileSync(file, JSON.stringify({ sessionId, active }));
			} catch {
				// keep polling
			}
		}, 100);
		timer.unref?.();
		pi.on("session_shutdown", async () => clearInterval(timer));
	});
}
`;
	let booted: Booted | undefined;
	const probeFile = join(scratch("pi-wake-e2e-probe-"), "liveness.json");
	try {
		// The observer rides along with the real extension: boot() loads -e EXT
		// plus whatever extra extensions the case names via env.
		const observerPath = join(dirname(probeFile), "observer.mjs");
		writeFileSync(observerPath, OBSERVER);
		process.env.WAKE_E2E_LIVENESS_FILE = probeFile;
		process.env.PI_WAKE_E2E_EXTRA_EXTENSIONS = observerPath;
		booted = await boot([
			{ calls: [{ name: "wake_up", args: { action: "schedule", after: "90m", prompt: "far future" } }] },
			{ text: "scheduled" },
		]);
		await booted.client.promptAndWait("Schedule a wake-up in 90 minutes.", undefined, TIMEOUT_MS);

		const state = await booted.client.getState();
		const sessionId = (state as { sessionId?: string }).sessionId;
		assert.ok(sessionId, "the session reports its id");
		await waitFor(() => existsSync(probeFile), "the observer to write its verdict");
		await waitFor(
			() => {
				try {
					return JSON.parse(readFileSync(probeFile, "utf8")).active === true;
				} catch {
					return false;
				}
			},
			"the registry to report this session active",
		);
		const verdict = JSON.parse(readFileSync(probeFile, "utf8"));
		assert.equal(verdict.sessionId, sessionId, "the observer asked about this session");
		assert.equal(verdict.active, true, "with a wake-up pending the host must not evict this process");
		console.log("  ok   liveness：pending 时注册表对本会话给出 active，宿主回收前会问到");
	} finally {
		delete process.env.WAKE_E2E_LIVENESS_FILE;
		delete process.env.PI_WAKE_E2E_EXTRA_EXTENSIONS;
		await teardown(booted);
		rmSync(dirname(probeFile), { recursive: true, force: true });
	}
}

// 4. Kill the process with a wake-up pending; reopen the same session file and
// the overdue wake-up replays. This is the "pi was not running" path, driven
// through real process death and a real session file.
{
	let first: Booted | undefined;
	let second: Booted | undefined;
	const sessionDir = scratch("pi-wake-e2e-sessions-");
	try {
		first = await boot(
			[
				{ calls: [{ name: "wake_up", args: { action: "schedule", after: "400ms", prompt: "E2E-REPLAY-MARKER" } }] },
				{ text: "scheduled" },
			],
			{ sessionDir },
		);
		await first.client.promptAndWait("Schedule a wake-up in 400ms with E2E-REPLAY-MARKER.", undefined, TIMEOUT_MS);

		// Find the session file this process wrote, then kill the process hard.
		await waitFor(() => {
			const files = readdirSync(sessionDir, { recursive: true }).flatMap((entry) => (Array.isArray(entry) ? entry : [entry]));
			return files.some((entry) => String(entry).endsWith(".jsonl"));
		}, "the session file to appear");
		const sessionFile = readdirSync(sessionDir, { recursive: true })
			.flatMap((entry) => (Array.isArray(entry) ? entry.map((part) => join(sessionDir, String(part))) : [join(sessionDir, String(entry))]))
			.find((entry) => entry.endsWith(".jsonl"));
		assert.ok(sessionFile && existsSync(sessionFile), "the session file exists before the kill");

		first.unsubscribe();
		await first.client.stop().catch(() => undefined);
		await delay(700); // let the 400ms slot pass while pi is down

		// Reopen the same session: session_start replays the overdue wake-up.
		second = await boot([{ text: "replayed" }], { sessionFile });
		await waitFor(() => second!.mock.consumed >= 1, "the replayed wake-up turn to run");
		const replayRequest = JSON.stringify(second.mock.requests.at(-1));
		assert.match(replayRequest, /E2E-REPLAY-MARKER/, "the replay carries the original instruction");
		assert.match(replayRequest, /late/, "the replay says it is late");
		console.log("  ok   进程被杀后重开会话：过期唤醒补发并标注迟到，指令不丢");
	} finally {
		await teardown(first).catch(() => undefined);
		await teardown(second);
		rmSync(sessionDir, { recursive: true, force: true });
	}
}

// 5. A `wait` wake-up fires when its command exits — the child process,
// started by the real session, is the clock.
{
	let booted: Booted | undefined;
	try {
		booted = await boot([
			{ calls: [{ name: "wake_up", args: { action: "schedule", wait: "sleep 0.3; echo WAIT-DONE", prompt: "command finished" } }] },
			{ text: "waiting" },
			{ text: "wait woke" },
		]);
		await booted.client.promptAndWait("Schedule a wake-up that waits for a short command.", undefined, TIMEOUT_MS);
		await waitFor(() => booted!.mock.consumed >= 3, "the wait wake-up turn to run");
		const texts = assistantTexts(booted.events);
		assert.ok(texts.includes("wait woke"), `the wait wake-up turn ran; saw ${JSON.stringify(texts)}`);
		const wakeRequest = JSON.stringify(booted.mock.requests.at(-1));
		assert.match(wakeRequest, /WAIT-DONE/, "the command's output rides along as evidence");
		console.log("  ok   wait 唤醒：子命令退出后开一轮，输出证据送达");
	} finally {
		await teardown(booted);
	}
}

console.log("\npi-wake e2e 通过");
