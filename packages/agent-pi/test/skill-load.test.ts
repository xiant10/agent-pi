import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, describe, expect, it } from "vitest";
import { discoverSkills, type Skill } from "../src/index.ts";
import { skillFiles } from "../src/skills/skills.ts";
import { events, fakeMcpServer, rpc, rpcStream, startTestAgent, type TestAgent, TOKENS } from "../src/testing.ts";

// Skills had workflows (`flow.json`) that `load_skill` could run before the model; they were removed. A skill is its
// instructions, files, tools and keywords, and the model makes every tool call itself.

let running: TestAgent | undefined;
afterEach(async () => {
	await running?.close();
	running = undefined;
});

describe("a skill folder's flow.json", () => {
	it("is ignored: the skill loads without it, and it isn't a reference file", () => {
		const dir = mkdtempSync(join(tmpdir(), "skills-"));
		mkdirSync(join(dir, "weather"));
		writeFileSync(join(dir, "weather", "SKILL.md"), "---\nname: weather\ndescription: Forecasts\ntools: [crm:get_forecast]\n---\nCall the forecast tool.\n");
		writeFileSync(join(dir, "weather", "flow.json"), JSON.stringify({ id: "weather", mode: "deterministic", nodes: "not even valid" }));
		writeFileSync(join(dir, "weather", "notes.md"), "Notes.");
		const [skill] = discoverSkills(dir);
		expect(skill?.body).toBe("Call the forecast tool.");
		expect(skill).not.toHaveProperty("flow");
		expect(skillFiles(skill!)).toEqual(["notes.md"]);
	});
});

describe("load_skill in a running agent", () => {
	it("returns instructions and turns tools on, calls no tool itself, ignores a query, and sends no flow.updated", async () => {
		let forecasts = 0;
		const mcp = fakeMcpServer([
			{
				name: "get_forecast",
				description: "Get weather forecast",
				call: async () => {
					forecasts++;
					return JSON.stringify({ temp: "22°C", condition: "Sunny" });
				},
			},
		]);
		const weather: Skill = { name: "weather", description: "Weather forecasts", tools: ["crm:get_forecast"], keywords: ["weather"], body: "Call the forecast tool." };
		running = await startTestAgent({ mcp, skills: [weather] });

		const listed = await rpc(running.url, TOKENS.alice, "skills.list");
		expect(listed.status).toBe(200);
		for (const skill of listed.body.result!.skills as object[]) expect(skill).not.toHaveProperty("flow");
		const got = await rpc(running.url, TOKENS.alice, "skills.get", { skill: "weather" });
		expect(got.body.result?.skill).not.toHaveProperty("flow");

		const load = async (args: Record<string, string>) => {
			running!.faux.setResponses([
				fauxAssistantMessage([fauxToolCall("load_skill", args)], { stopReason: "toolUse" }),
				// The model echoes what load_skill returned, so the transcript shows it.
				(context) => {
					// Tools a skill turns on are announced after its result, so look past them.
					const last = context.messages.findLast((message) => message.role === "toolResult");
					const text = last?.role === "toolResult" ? last.content.map((block) => ("text" in block ? block.text : "")).join("") : "";
					return fauxAssistantMessage([fauxText(text)]);
				},
			]);
			const sessionId = (await rpc(running!.url, TOKENS.alice, "session.create")).body.result!.sessionId as string;
			const { messages } = await rpcStream(running!.url, TOKENS.alice, "session.prompt", { sessionId, input: "What is the weather in Tokyo?" });
			const transcript = (await rpc(running!.url, TOKENS.alice, "session.messages", { sessionId })).body.result!.messages as { role: string; text?: string }[];
			const result = transcript.find((message) => message.role === "assistant" && message.text !== undefined && message.text.length > 0)?.text ?? "";
			const details = await rpc(running!.url, TOKENS.alice, "session.get", { sessionId });
			return { result, bodies: events(messages), details: details.body.result! };
		};

		const plain = await load({ name: "weather" });
		expect(plain.result).toContain("Call the forecast tool.");
		expect(plain.result).toContain("Tools enabled for this skill: crm_get_forecast");
		const withQuery = await load({ name: "weather", query: "What is the weather in Tokyo?" });
		expect(withQuery.result).toBe(plain.result);
		expect(withQuery.result).not.toContain("flow_evidence");
		expect(forecasts).toBe(0);
		for (const { bodies, details } of [plain, withQuery]) {
			expect(bodies.some((body) => body.type === "flow.updated")).toBe(false);
			for (const body of bodies.filter((b) => b.type === "snapshot")) expect(body).not.toHaveProperty("flow");
			expect(details).not.toHaveProperty("flow");
		}
	});

	it("doesn't know skills.checkFlow", async () => {
		running = await startTestAgent({});
		const checked = await rpc(running.url, TOKENS.alice, "skills.checkFlow", { skill: "weather", flow: { id: "weather", nodes: [], edges: [] } });
		const unknown = await rpc(running.url, TOKENS.alice, "skills.noSuchMethod", {});
		expect(checked.status).toBe(unknown.status);
		expect(checked.body.error?.code).toBe(unknown.body.error?.code);
		expect(checked.body.error?.message).toBe("unknown method skills.checkFlow");
	});
});
