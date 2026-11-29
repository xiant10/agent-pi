import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Api, Context, Model } from "@earendil-works/pi-ai";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { type RunningAgent, startAgent } from "../src/app.ts";
import { ACKNOWLEDGEMENT_TEXT_TOKENS, ACKNOWLEDGEMENT_THINKING_TOKENS, acknowledgementLimits, anthropicBaseUrl, createConfiguredModels, type ModelConfig } from "../src/agent/models.ts";
import { StaticTokenAuthenticator } from "../src/auth/static-token.ts";
import { type AppConfig, loadConfig } from "../src/config.ts";
import { GATEWAY_IDENTITY_HEADERS } from "../src/identity.ts";
import { definePlugin, defineTool } from "../src/index.ts";
import { events, rpc, rpcStream, TOKENS, testConfig, waitFor } from "../src/testing.ts";
import { SILENT_LOGGER } from "../src/util/log.ts";

/** One request the fake gateway saw. */
type Seen = { path: string; headers: IncomingHttpHeaders; body: Record<string, unknown> };
/** How the fake gateway answers one request: a status and a body (SSE text for a stream). */
type Answer = { status?: number; body: string; contentType?: string };

let gateway: Server | undefined;
let agent: RunningAgent | undefined;
afterEach(async () => {
	await agent?.close();
	await new Promise((resolve) => (gateway === undefined ? resolve(undefined) : gateway.close(resolve)));
	agent = undefined;
	gateway = undefined;
});

const sse = (...events: Record<string, unknown>[]) => events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");

/** A Claude reply as Anthropic streams it. */
function reply(blocks: Record<string, unknown>[], stop: string, usage = { input_tokens: 100, cache_read_input_tokens: 50, output_tokens: 20 }, end = true): string {
	const out: Record<string, unknown>[] = [
		{ type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "claude-haiku-5-5", content: [], stop_reason: null, usage: { ...usage, output_tokens: 1 } } },
	];
	blocks.forEach((block, index) => {
		if (block.type === "thinking") {
			out.push({ type: "content_block_start", index, content_block: { type: "thinking", thinking: "", signature: "" } });
			out.push({ type: "content_block_delta", index, delta: { type: "thinking_delta", thinking: block.thinking } });
			out.push({ type: "content_block_delta", index, delta: { type: "signature_delta", signature: block.signature } });
		} else if (block.type === "tool_use") {
			out.push({ type: "content_block_start", index, content_block: { type: "tool_use", id: block.id, name: block.name, input: {} } });
			out.push({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) } });
		} else {
			out.push({ type: "content_block_start", index, content_block: { type: "text", text: "" } });
			out.push({ type: "content_block_delta", index, delta: { type: "text_delta", text: block.text } });
		}
		out.push({ type: "content_block_stop", index });
	});
	if (!end) return sse(...out);
	out.push({ type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: usage.output_tokens } });
	out.push({ type: "message_stop" });
	return sse(...out);
}

const text = (t: string) => ({ body: reply([{ type: "text", text: t }], "end_turn") });

/** A gateway answering each request with the next answer, the last one again when they run out. */
async function startGateway(answers: Answer[]): Promise<{ url: string; seen: Seen[] }> {
	const seen: Seen[] = [];
	let next = 0;
	gateway = createServer((req, res) => {
		let raw = "";
		req.on("data", (chunk) => (raw += chunk));
		req.on("end", () => {
			seen.push({ path: (req.url ?? "").split("?")[0]!, headers: req.headers, body: JSON.parse(raw || "{}") });
			const answer = answers[Math.min(next++, answers.length - 1)]!;
			const status = answer.status ?? 200;
			res.writeHead(status, { "content-type": answer.contentType ?? (status === 200 ? "text/event-stream" : "application/json") });
			res.end(answer.body);
		});
	});
	await new Promise<void>((resolve) => gateway!.listen(0, "127.0.0.1", resolve));
	return { url: `http://127.0.0.1:${(gateway.address() as AddressInfo).port}/v1`, seen };
}

const messagesEntry = (url: string): ModelConfig => ({
	provider: "openai-compatible",
	providerId: "gateway-messages",
	modelId: "claude-haiku-5-5",
	baseUrl: url,
	api: "anthropic-messages",
	apiKeyEnv: "TEST_GATEWAY_KEY",
	identityHeaders: GATEWAY_IDENTITY_HEADERS,
});

process.env.TEST_GATEWAY_KEY = "gateway-key";

describe("api: anthropic-messages, through pi-ai", () => {
	const modelOf = (url: string): { complete: (context: Context, options?: Record<string, unknown>) => Promise<unknown>; model: Model<Api> } => {
		const { models, refs } = createConfiguredModels({ claude: messagesEntry(url) });
		const ref = refs.get("claude")!;
		const model = models.getModel(ref.provider, ref.modelId)!;
		return { model, complete: (context, options) => models.completeSimple(model, context, options as never) };
	};
	const hi: Context = { systemPrompt: "Be brief.", messages: [{ role: "user", content: "hi", timestamp: 0 }] };

	it("posts to the gateway's /v1/messages with the entry's key", async () => {
		const { url, seen } = await startGateway([text("hello")]);
		expect(anthropicBaseUrl(url)).toBe(url.slice(0, -"/v1".length));
		await modelOf(url).complete(hi);
		expect(seen[0]!.path).toBe("/v1/messages");
		expect(seen[0]!.headers["x-api-key"]).toBe("gateway-key");
		expect(seen[0]!.headers["anthropic-version"]).toBeDefined();
		// No beta flag the gateway would have to allow.
		expect(seen[0]!.headers["anthropic-beta"]).toBeUndefined();
		expect(seen[0]!.body).toMatchObject({ model: "claude-haiku-5-5", stream: true });
	});

	it("sends no thinking settings at level off, and adaptive thinking with an effort above it", async () => {
		const { url, seen } = await startGateway([text("a")]);
		const { complete } = modelOf(url);
		await complete(hi);
		expect(seen[0]!.body.thinking).toBeUndefined();
		expect(seen[0]!.body.output_config).toBeUndefined();
		await complete(hi, { reasoning: "medium" });
		expect((seen[1]!.body.thinking as { type: string }).type).toBe("adaptive");
		expect(seen[1]!.body.output_config).toEqual({ effort: "medium" });
	});

	it("marks the system prompt, tools and newest message for caching, as cacheRetention says", async () => {
		const { url, seen } = await startGateway([text("a")]);
		const { complete } = modelOf(url);
		const withTool: Context = { ...hi, tools: [{ name: "weather", description: "Weather.", parameters: Type.Object({ city: Type.String() }) }] };
		await complete(withTool);
		const body = JSON.stringify(seen[0]!.body);
		const system = seen[0]!.body.system as { cache_control?: unknown }[];
		const tools = seen[0]!.body.tools as { cache_control?: unknown }[];
		expect(system.at(-1)!.cache_control).toEqual({ type: "ephemeral" });
		expect(tools.at(-1)!.cache_control).toEqual({ type: "ephemeral" });
		expect(body.split('"cache_control"').length - 1).toBeGreaterThanOrEqual(3);
		await complete(withTool, { cacheRetention: "long" });
		expect((seen[1]!.body.system as { cache_control?: unknown }[]).at(-1)!.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
		await complete(withTool, { cacheRetention: "none" });
		expect(JSON.stringify(seen[2]!.body)).not.toContain("cache_control");
	});

	it("sends a tool loop as tool_use and tool_result blocks, with the signed thinking unchanged", async () => {
		const { url, seen } = await startGateway([text("Sunny.")]);
		const { complete, model } = modelOf(url);
		const loop: Context = {
			systemPrompt: "Be brief.",
			messages: [
				{ role: "user", content: "weather?", timestamp: 0 },
				{
					role: "assistant",
					api: model.api,
					provider: model.provider,
					model: model.id,
					content: [
						{ type: "thinking", thinking: "look it up", thinkingSignature: "sig-123" },
						{ type: "toolCall", id: "toolu_1", name: "weather", arguments: { city: "Paris" } },
					],
					usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
					stopReason: "toolUse",
					timestamp: 0,
				},
				{ role: "toolResult", toolCallId: "toolu_1", toolName: "weather", content: [{ type: "text", text: "sunny" }], isError: false, timestamp: 0 },
			],
			tools: [{ name: "weather", description: "Weather.", parameters: Type.Object({ city: Type.String() }) }],
		};
		await complete(loop, { reasoning: "medium" });
		const messages = seen[0]!.body.messages as { role: string; content: Record<string, unknown>[] }[];
		expect(messages[1]!.content[0]).toMatchObject({ type: "thinking", thinking: "look it up", signature: "sig-123" });
		expect(messages[1]!.content[1]).toMatchObject({ type: "tool_use", id: "toolu_1", name: "weather", input: { city: "Paris" } });
		expect(messages[2]).toMatchObject({ role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1" }] });
	});

	it("leaves Claude's signed thinking out when the conversation moves to a Chat Completions entry", async () => {
		const chat: Seen[] = [];
		const chatServer = createServer((req, res) => {
			let raw = "";
			req.on("data", (c) => (raw += c));
			req.on("end", () => {
				chat.push({ path: req.url ?? "", headers: req.headers, body: JSON.parse(raw) });
				res.writeHead(200, { "content-type": "text/event-stream" });
				res.write(`data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 0, model: "q", choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }] })}\n\n`);
				res.end(`data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 0, model: "q", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
			});
		});
		await new Promise<void>((resolve) => chatServer.listen(0, "127.0.0.1", resolve));
		const chatUrl = `http://127.0.0.1:${(chatServer.address() as AddressInfo).port}/v1`;
		try {
			const { models, refs } = createConfiguredModels({
				claude: messagesEntry("http://127.0.0.1:1/v1"),
				qwen: { provider: "openai-compatible", providerId: "gateway-chat", modelId: "qwen-flash", baseUrl: chatUrl, apiKeyEnv: "TEST_GATEWAY_KEY" },
			});
			const claude = models.getModel(refs.get("claude")!.provider, "claude-haiku-5-5")!;
			const qwen = models.getModel(refs.get("qwen")!.provider, "qwen-flash")!;
			await models.completeSimple(qwen, {
				messages: [
					{ role: "user", content: "hi", timestamp: 0 },
					{
						role: "assistant",
						api: claude.api,
						provider: claude.provider,
						model: claude.id,
						content: [{ type: "thinking", thinking: "secret", thinkingSignature: "sig-xyz" }, { type: "text", text: "hello" }],
						usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
						stopReason: "stop",
						timestamp: 0,
					},
					{ role: "user", content: "and?", timestamp: 0 },
				],
			});
			expect(chat[0]!.path).toBe("/v1/chat/completions");
			expect(JSON.stringify(chat[0]!.body)).not.toContain("sig-xyz");
		} finally {
			await new Promise((resolve) => chatServer.close(resolve));
		}
	});
});

describe("api: anthropic-messages, in a running agent", () => {
	const weather = defineTool({
		name: "weather",
		description: "Weather for a city.",
		parameters: Type.Object({ city: Type.String() }),
		replay: "safe",
		execute: async () => ({ output: [{ type: "text", text: "sunny" }] }),
	});
	const plugin = definePlugin({ name: "wx", tools: [weather], beforePrompt: () => ({ activateTools: ["wx:weather"] }) });

	async function start(url: string, overrides: Partial<AppConfig> = {}, plugins = [plugin], storage = true) {
		const base = testConfig();
		agent = await startAgent(testConfig({ models: { main: messagesEntry(url) }, ...overrides, durable: { ...base.durable, ...overrides.durable } }), {
			log: SILENT_LOGGER,
			...(storage ? { storage: new MemoryStorage() } : {}),
			authenticator: new StaticTokenAuthenticator(new Map([[TOKENS.alice, "alice"]])),
			plugins,
		});
		const url2 = `http://127.0.0.1:${agent.port}/agent`;
		const sessionId = (await rpc(url2, TOKENS.alice, "session.create")).body.result!.sessionId as string;
		return { url: url2, sessionId };
	}

	const toolTurn = reply(
		[
			{ type: "thinking", thinking: "check the weather", signature: "sig-turn" },
			{ type: "tool_use", id: "toolu_9", name: "weather", input: { city: "Paris" } },
		],
		"tool_use",
	);

	it("runs a tool loop on the gateway's Messages route, signed thinking and identity included", async () => {
		const { url, seen } = await startGateway([{ body: toolTurn }, text("Sunny in Paris.")]);
		const running = await start(url);
		const answer = await rpc(running.url, TOKENS.alice, "session.prompt", { sessionId: running.sessionId, input: "weather in Paris?" });
		expect(answer.body.result).toMatchObject({ text: "Sunny in Paris." });
		expect((seen[0]!.body.tools as { name: string }[]).map((t) => t.name)).toContain("weather");
		expect(seen.map((s) => s.path)).toEqual(["/v1/messages", "/v1/messages"]);
		expect(seen[0]!.headers).toMatchObject({ "x-session-id": running.sessionId, "x-user-id": "alice", "x-api-key": "gateway-key" });
		const messages = seen[1]!.body.messages as { role: string; content: Record<string, unknown>[] }[];
		const assistant = messages.find((m) => m.role === "assistant")!;
		expect(assistant.content[0]).toMatchObject({ type: "thinking", signature: "sig-turn" });
		expect(assistant.content[1]).toMatchObject({ type: "tool_use", id: "toolu_9", input: { city: "Paris" } });
		expect(messages.at(-1)).toMatchObject({ role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_9" }] });
		expect(JSON.stringify(messages.at(-1))).toContain("sunny");
		expect(seen[0]!.body.thinking).toBeUndefined();

		// Session usage counts cache reads: 100 input + 50 cache read + 20 output, twice.
		const session = (await rpc(running.url, TOKENS.alice, "session.get", { sessionId: running.sessionId })).body.result!;
		const spent = Object.values((session.usage as { models: Record<string, { input: number; cacheRead: number; output: number; totalTokens: number }> }).models)[0]!;
		expect(spent).toMatchObject({ input: 200, cacheRead: 100, output: 40, totalTokens: 340 });
	});

	it("retries an overloaded stream before any text, and shows the retry", async () => {
		const overloaded = sse({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } });
		const { url, seen } = await startGateway([{ body: overloaded }, text("fine now")]);
		const running = await start(url, { durable: { stream: {}, compaction: { enabled: false }, retry: { maxRetries: 2, baseDelayMs: 10 } } });
		const stream = await rpcStream(running.url, TOKENS.alice, "session.prompt", { sessionId: running.sessionId, input: "hi" });
		const all = events(stream.messages);
		expect(all.some((event) => event.type === "retry")).toBe(true);
		expect(seen).toHaveLength(2);
		const answer = stream.messages.find((m) => m.data.result !== undefined)!.data.result as { text: string };
		expect(answer.text).toBe("fine now");
	});

	it("treats a stream without message_stop as broken off", async () => {
		const cut = reply([{ type: "text", text: "partial" }], "end_turn", undefined, false);
		const { url, seen } = await startGateway([{ body: cut }, text("whole")]);
		const running = await start(url, { durable: { stream: {}, compaction: { enabled: false }, retry: { maxRetries: 2, baseDelayMs: 10 } } });
		const answer = await rpc(running.url, TOKENS.alice, "session.prompt", { sessionId: running.sessionId, input: "hi" });
		expect(seen.length).toBeGreaterThanOrEqual(2);
		expect(answer.body.result).toMatchObject({ text: "whole" });
	});

	it("compacts on 'prompt is too long'", async () => {
		const tooLong = { status: 400, body: JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "prompt is too long: 213462 tokens > 200000 maximum" } }) };
		const { url, seen } = await startGateway([text("first answer"), tooLong, text("summary of the conversation"), text("answer after compaction")]);
		// Keep almost nothing, so the short conversation has a part to compact.
		const running = await start(url, { durable: { stream: {}, compaction: { enabled: true, keepRecentTokens: 1 }, retry: { maxRetries: 0 } } });
		await rpc(running.url, TOKENS.alice, "session.prompt", { sessionId: running.sessionId, input: "first" });
		const answer = await rpc(running.url, TOKENS.alice, "session.prompt", { sessionId: running.sessionId, input: "second" });
		expect(seen.length).toBeGreaterThanOrEqual(4);
		expect(seen.every((s) => s.path === "/v1/messages")).toBe(true);
		expect(answer.body.result).toMatchObject({ text: "answer after compaction" });
	});

	it("keeps the signed thinking through a restart mid-turn", async () => {
		let release = () => {};
		const gate = new Promise<void>((resolve) => (release = resolve));
		let runs = 0;
		const slow = defineTool({
			name: "weather",
			description: "Weather for a city.",
			parameters: Type.Object({ city: Type.String() }),
			replay: "safe",
			execute: async () => {
				runs++;
				if (runs === 1) await gate;
				return { output: [{ type: "text", text: "sunny" }] };
			},
		});
		const slowPlugin = definePlugin({ name: "wx", tools: [slow], beforePrompt: () => ({ activateTools: ["wx:weather"] }) });
		const { url, seen } = await startGateway([{ body: toolTurn }, text("Sunny after restart.")]);
		const path = join(mkdtempSync(join(tmpdir(), "agent-messages-")), "agent.sqlite");
		const config = { storage: { kind: "sqlite" as const, path }, instanceId: "crash" };
		const first = await start(url, config, [slowPlugin], false);
		void rpc(first.url, TOKENS.alice, "session.prompt", { sessionId: first.sessionId, input: "weather?" }).catch(() => undefined);
		await waitFor(() => runs === 1);
		const image = join(mkdtempSync(join(tmpdir(), "agent-crash-")), "agent.sqlite");
		const database = new DatabaseSync(path);
		database.exec(`VACUUM INTO '${image}'`);
		database.close();
		release();
		await agent!.close();
		agent = undefined;

		const seenBefore = seen.length;
		await start(url, { storage: { kind: "sqlite", path: image }, instanceId: "crash" }, [slowPlugin], false);
		await waitFor(() => seen.length > seenBefore, 10_000);
		const resumed = seen.at(-1)!;
		const assistant = (resumed.body.messages as { role: string; content: Record<string, unknown>[] }[]).find((m) => m.role === "assistant")!;
		expect(assistant.content[0]).toMatchObject({ type: "thinking", thinking: "check the weather", signature: "sig-turn" });
	}, 20_000);
});

describe("api: anthropic-messages in agent.json", () => {
	const write = (api: string) => {
		const dir = mkdtempSync(join(tmpdir(), "agent-json-"));
		const file = join(dir, "agent.json");
		writeFileSync(
			file,
			JSON.stringify({
				agent: "t",
				auth: { kind: "static", tokens: "{}" },
				instructions: [],
				models: { chat: { provider: "openai-compatible", modelId: "claude-haiku-5-5", baseUrl: "http://gateway/v1", api } },
				defaultProfile: "chat",
				profiles: { chat: { model: "chat" } },
			}),
		);
		return file;
	};

	it("loads anthropic-messages and refuses an api it doesn't know, naming the field", () => {
		expect(loadConfig(write("anthropic-messages")).models.chat).toMatchObject({ api: "anthropic-messages" });
		expect(() => loadConfig(write("messages"))).toThrow(/models\.chat\.api/);
	});
});

describe("acknowledgement limits", () => {
	it("leave room for Claude's thinking at low effort, and keep the text cap elsewhere", () => {
		expect(acknowledgementLimits({ api: "anthropic-messages", id: "claude-haiku-5-5" })).toEqual({ maxTokens: ACKNOWLEDGEMENT_TEXT_TOKENS + ACKNOWLEDGEMENT_THINKING_TOKENS, reasoning: "minimal" });
		expect(acknowledgementLimits({ api: "openai-completions", id: "qwen3.5-flash" })).toEqual({ maxTokens: ACKNOWLEDGEMENT_TEXT_TOKENS, samplingParams: { enable_thinking: false } });
		expect(acknowledgementLimits({ api: "openai-completions", id: "fast" })).toEqual({ maxTokens: ACKNOWLEDGEMENT_TEXT_TOKENS });
	});
});
