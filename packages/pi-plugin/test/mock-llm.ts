// A scripted OpenAI-compatible mock LLM on node stdlib only.
//
// Why: pi-wake's behaviours (sleep ban, wake-up firing, liveness) need a real
// pi session to be observable end to end — the model must really call tools and
// the extension must really intercept them. A scripted server turns "what the
// model says" into a queue, so "no further turn happened" has a deterministic
// check: the queue must not be consumed past the scripted steps. Steps can be
// decided from the request messages, e.g. echoing the last tool result so the
// test asserts on the refusal text the model actually received.
//
// Trimmed copy of pi-subagents-extend's test/mock-llm.ts (sequential script
// mode only; no fixture session routing).

import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";

/** One tool call the scripted model makes: name + arguments. */
export interface ScriptedCall {
	name: string;
	args?: Record<string, unknown>;
}

/** Text reply, or tool calls; exactly one shape per step. */
export type ScriptedStep = { text: string; calls?: undefined } | { calls: ScriptedCall[]; text?: undefined };

/** A step can look at the request (e.g. echo the last tool result) before deciding. */
export type ScriptedStepFn = (messages: unknown[]) => ScriptedStep;

export type Scripted = ScriptedStep | ScriptedStepFn;

export interface MockLlm {
	url: string;
	port: number;
	/** Every /chat/completions request body, in arrival order. */
	requests: Record<string, unknown>[];
	readonly consumed: number;
	readonly remaining: number;
	stop(): Promise<void>;
}

type FinishReason = "stop" | "tool_calls" | null;

export async function startMockLlm({ steps, model = "mock-1" }: { steps: Scripted[]; model?: string }): Promise<MockLlm> {
	const requests: Record<string, unknown>[] = [];
	let cursor = 0;

	const server = createServer(async (req, res) => {
		const url = new URL(req.url ?? "/", "http://127.0.0.1");
		if (req.method === "GET" && url.pathname.endsWith("/models")) {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ object: "list", data: [{ id: model, object: "model", owned_by: "mock" }] }));
			return;
		}
		if (req.method !== "POST" || !url.pathname.endsWith("/chat/completions")) {
			res.writeHead(404, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: { message: `unexpected ${req.method} ${url.pathname}` } }));
			return;
		}

		const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
		requests.push(body);
		const messages = Array.isArray(body.messages) ? (body.messages as unknown[]) : [];

		const scripted = steps[cursor];
		cursor += 1;
		// The script ran out: the session asked for a turn the test did not
		// script. Fail loudly instead of answering something plausible.
		if (!scripted) {
			res.writeHead(500, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: { message: `mock script exhausted after ${steps.length} steps` } }));
			return;
		}
		const step = typeof scripted === "function" ? scripted(messages) : scripted;

		if (body.stream === false) {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify(nonStreaming(step, model)));
			return;
		}
		res.writeHead(200, {
			"content-type": "text/event-stream",
			"cache-control": "no-cache",
			connection: "keep-alive",
		});
		writeStream(res, step, model);
	});

	await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
	const address = server.address();
	if (address === null || typeof address === "string") throw new Error("the mock server did not bind a TCP port");

	return {
		url: `http://127.0.0.1:${address.port}/v1`,
		port: address.port,
		requests,
		get consumed() {
			return cursor;
		},
		get remaining() {
			return Math.max(0, steps.length - cursor);
		},
		stop: () =>
			new Promise<void>((done) => {
				server.closeAllConnections();
				server.close(() => done());
			}),
	};
}

function readBody(req: IncomingMessage): Promise<string> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		req.on("data", (c: Buffer) => chunks.push(c));
		req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
		req.on("error", reject);
	});
}

function chunk(delta: Record<string, unknown>, finishReason: FinishReason = null, model = "mock-1"): Record<string, unknown> {
	return {
		id: "chatcmpl-mock",
		object: "chat.completion.chunk",
		created: 1_700_000_000,
		model,
		choices: [{ index: 0, delta, finish_reason: finishReason }],
	};
}

function writeStream(res: ServerResponse, step: ScriptedStep, model: string): void {
	const send = (payload: Record<string, unknown>): boolean => res.write(`data: ${JSON.stringify(payload)}\n\n`);

	if (step.text !== undefined) {
		send(chunk({ role: "assistant", content: step.text }, null, model));
		send(chunk({}, "stop", model));
	} else {
		const toolCalls = (step.calls ?? []).map((call: ScriptedCall, index: number) => ({
			index,
			id: `call_mock_${index}`,
			type: "function",
			function: { name: call.name, arguments: JSON.stringify(call.args ?? {}) },
		}));
		send(chunk({ role: "assistant", tool_calls: toolCalls }, null, model));
		send(chunk({}, "tool_calls", model));
	}
	res.write("data: [DONE]\n\n");
	res.end();
}

function nonStreaming(step: ScriptedStep, model: string): Record<string, unknown> {
	const base = { id: "chatcmpl-mock", object: "chat.completion", created: 1_700_000_000, model };
	if (step.text !== undefined) {
		return {
			...base,
			choices: [{ index: 0, message: { role: "assistant", content: step.text }, finish_reason: "stop" }],
		};
	}
	return {
		...base,
		choices: [
			{
				index: 0,
				message: {
					role: "assistant",
					content: null,
					tool_calls: (step.calls ?? []).map((call: ScriptedCall, index: number) => ({
						id: `call_mock_${index}`,
						type: "function",
						function: { name: call.name, arguments: JSON.stringify(call.args ?? {}) },
					})),
				},
				finish_reason: "tool_calls",
			},
		],
	};
}
