---
title: "Building agents on agent-pi"
audience: consumer
kind: guide
status: current
summary: "Build a product on agent-pi: an agent app, its configuration, skills, tools and plugins, then test and ship it."
---

# Building agents on agent-pi

This guide is for developers who build a product on the `agent-pi` package: a new agent app, its configuration,
skills, tools, and plugins, and how to test and ship it. For why the harness works the way it does, read
[`design.md`](../design.md); for the wire protocol, the [README](../../README.md#protocol).

- [The split: harness and app](#the-split-harness-and-app)
- [Create an app](#create-an-app)
- [Configuration](#configuration)
- [Prompts and profiles](#prompts-and-profiles)
- [Tools: MCP servers and the active set](#tools-mcp-servers-and-the-active-set)
- [Skills](#skills)
- [Plugins](#plugins)
- [Durability rules for plugin code](#durability-rules-for-plugin-code)
- [Testing](#testing)
- [Deploying](#deploying)
- [Calling the agent from a client](#calling-the-agent-from-a-client)
- [Checklist](#checklist)

## The split: harness and app

`agent-pi` owns everything that is the same for every product:

| The harness (`packages/agent-pi`) | Your app (`apps/<name>`) |
|---|---|
| Streamable HTTP transport, JSON-RPC methods, SSE events, resume | `config/agent.json`: models, profiles, limits, MCP servers |
| JWT and static-token auth, session ownership, limits | Prompt files: persona, rules, per-profile instructions |
| Durable sessions, runs, and tool calls in SQLite; restart recovery | Skills: task instructions plus the tools they need |
| MCP connections, the tool catalog, search, preloading, eviction | Plugins: deterministic business logic, in-process tools, integrations |
| Steering, barge-in, speech segmentation, the expert tool | Tests of your plugins against the real harness |
| The plugin contract and an IoC container | The entry point and the Docker image |

The harness contains no prompt text, persona, model choice, or integration. If you find yourself wanting to edit
`packages/agent-pi` for one product, look for a plugin hook first; if none fits, the hook is what the harness should
gain. A plugin that more than one app needs belongs in [`agent-pi/plugins`](#ready-made-plugins), which apps opt into.

## Create an app

Agents share one runtime: each agent is a folder of configuration, and each runs as its own process. The `assistant`
app is the reference. A minimal agent is three files, and no code:

```
apps/my-agent/
  package.json
  config/agent.json
  prompts/base.md
```

**`package.json`**: the workspace resolves `agent-pi` from `packages/agent-pi`.

```json
{
	"name": "my-agent",
	"private": true,
	"type": "module",
	"engines": { "node": ">=24.21.0" },
	"scripts": {
		"start": "AGENT_CONFIG=config/agent.json node --disable-warning=ExperimentalWarning ../../packages/agent-pi/src/main.ts",
		"test": "vitest --run"
	},
	"dependencies": { "agent-pi": "*" }
}
```

**`config/agent.json`**: the smallest useful configuration. Paths are relative to this file.

```json
{
	"agent": "my-agent",
	"port": "${PORT:-9800}",
	"storage": { "kind": "sqlite", "path": "${AGENT_DATA_DIR:-../data}/my-agent.sqlite" },
	"auth": { "kind": "${AUTH_KIND:-jwt}", "tokens": "${AGENT_TOKENS:-}", "jwksUrl": "${JWT_JWKS_URL:-}", "algorithms": "RS256" },
	"models": {
		"main": {
			"provider": "openai-compatible",
			"modelId": "${MODEL_ID}",
			"baseUrl": "${LLM_BASE_URL}",
			"apiKeyEnv": "LLM_API_KEY"
		}
	},
	"profiles": { "chat": { "model": "main", "maxActiveTools": 32 } },
	"instructions": [{ "name": "base", "file": "../prompts/base.md", "tag": false }],
	"plugins": [{ "use": "guardrails" }, { "use": "audit" }]
}
```

**Run it** (Node 24.21+ runs the `.ts` sources directly; there is no build step):

```bash
npm install
AUTH_KIND=static AGENT_TOKENS='{"dev-token":"dev"}' MODEL_ID=my-model \
  LLM_BASE_URL=http://localhost:7200/v1 LLM_API_KEY=... npm start -w my-agent

curl -s localhost:9800/agent -H 'authorization: Bearer dev-token' -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"session.create"}'
# -> {"result":{"sessionId":"<id>", ...}}
curl -s localhost:9800/agent -H 'authorization: Bearer dev-token' -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":2,"method":"session.prompt","params":{"sessionId":"<id>","input":"Hello"}}'
```

Add the app to the root `tsconfig.json` `include` if it lives outside `apps/*`, so `npm run check` typechecks it.

**Plugins of your own** need an entry point, because the shared runtime offers only `agent-pi/plugins`. Add
`src/main.ts`, extend the catalog so your config can `use` them, and point `start` at it:

```ts
import { runAgent } from "agent-pi";
import { builtinPlugins } from "agent-pi/plugins";
import { orders } from "./plugins/orders.ts";

await runAgent({
	config: new URL("../config/agent.json", import.meta.url),
	pluginCatalog: { ...builtinPlugins, orders: (options) => orders({ region: String(options.region) }) },
});
```

`runAgent()` loads `.env` and the config, starts the server, and handles SIGTERM. It also takes `plugins`, a list in
code that runs after the ones the config selects. If a plugin is useful to more than one agent, move it to
[`agent-pi/plugins`](#ready-made-plugins) instead, and those agents need no entry point.

Use `startAgent(config, options)` instead when you embed the agent in another process or need the `RunningAgent`
handle (its `close()`, `harness`, `catalog`, `container`). Keep to one agent per process in production: agents in one
process are isolated from each other's data, but a crash or storage failure takes all of them down.

An app in its own repository depends on a published `agent-pi`. Node does not strip types under `node_modules`, so
publishing needs a `tsc` step that emits `.js` first (see the README).

## Configuration

`loadConfig()` reads JSON, substitutes `${VAR}` and `${VAR:-default}` in every string (an unset variable without a
default is a startup error; a variable set to an empty string stays empty, unlike in a shell), and validates each
field, failing with the field's path. Numbers and booleans may arrive
as strings from substitution; lists may be comma-separated strings. `AGENT_CONFIG` replaces the config path, and
`AGENT_ENV_FILE` (default `.env`) is loaded first; variables already set in the environment win over the file.

| Key | Default | Notes |
|---|---|---|
| `agent` | required | Name of this agent, matching `[a-z][a-z0-9_-]*`: the start of session ids, and its name in logs, traces, and gateway headers. Treat it as permanent: storage belongs to one agent |
| `port`, `host` | `9800`, `0.0.0.0` | |
| `instanceId` | generated, stored | This replica of the agent, in session ids `<agent>.<instanceId>.<n>`; set one per replica (see [Deploying](#deploying)). Changing it orphans the sessions issued under the old one |
| `storage` | `sqlite`, `<agent>.sqlite` | Each agent needs its own file. `{ "kind": "memory" }` for throwaway runs |
| `plugins` | `[]` | `{ use, options }` entries, run in order. `use` names a plugin of the runtime's catalog; an unknown name or bad option stops startup |
| `auth` | required | `kind: "jwt"` (`algorithms`, `jwksUrl` or `publicKeyFiles` or `hmacSecret`, `issuer`, `audience`, `requiredScopes`, `userClaim`, `nameClaim`, `tenantClaim`, `clockToleranceSec`, `requireExp`, `maxTokenAgeSec`) or `kind: "static"` with `tokens` as a JSON map of token to user id (development only) |
| `models.<name>` | at least one | `provider`: `anthropic`, `openai`, or `openai-compatible` (`baseUrl`, `apiKeyEnv`, `api`: `chat-completions`, `responses` or `anthropic-messages`, `reasoning`, `contextWindow`, `maxOutputTokens`, `providerId`). Models of one `providerId` must share `baseUrl`, `api`, and `apiKeyEnv`. See [Claude through a gateway](#claude-through-a-gateway) |
| `profiles.<name>` | at least one | See [Prompts and profiles](#prompts-and-profiles) |
| `defaultProfile` | first profile | Used when `session.create` names none |
| `instructions` | `[]` | `{ name, file, tag }` system prompt sections, in order; `tag: true` (default) wraps them in `<name>` |
| `skillsDir` | none | See [Skills](#skills) |
| `mcpServers` | `[]` | See [Tools](#tools-mcp-servers-and-the-active-set) |
| `limits` | 20, 3, 200, 32000, 1 MB | `maxSessionsPerUser`, `maxConcurrentRunsPerUser`, `maxConcurrentRuns`, `maxInputChars`, `maxBodyBytes` |
| `http` | `/agent`, none, 15 s | `path`, `allowedOrigins` (browser origins; `*` allows all), `keepAliveMs` |
| `durable.stream` | | `timeoutMs` per model request, `cacheRetention`: `none`, `short`, `long` |
| `durable.compaction` | | `enabled`, `reserveTokens`, `keepRecentTokens`: summarize old context in long sessions |
| `durable.retry` | | `maxRetries`, `baseDelayMs` for failed model requests |
| `logLevel` | `info` | JSON lines on stdout |

Keep secrets in the environment, never in the JSON: `apiKeyEnv` names the variable holding a model key, and
`${VAR}` brings in everything else.


### Claude through a gateway

A gateway that also serves Anthropic's Messages API, as `ai-gateway` does at `/v1/messages`, takes Claude calls with nothing lost in translation: signed thinking across tool rounds, prompt caching and cache usage. Give the model entry `"api": "anthropic-messages"` and the same `baseUrl` as the gateway's Chat Completions entries; agent-pi drops the trailing `/v1`, because Anthropic's SDK adds `/v1/messages` itself. The key goes as `x-api-key`. Entries of one `providerId` share an `api`, so give the Messages entries their own `providerId`.

```json
"models": {
	"claude": {
		"provider": "openai-compatible",
		"providerId": "gateway-messages",
		"api": "anthropic-messages",
		"modelId": "claude-haiku-5-5",
		"baseUrl": "https://gateway.internal/v1",
		"apiKeyEnv": "LLM_API_KEY",
		"identityHeaders": "gateway"
	}
}
```

The gateway's alias names no model pi-ai knows, so agent-pi describes it as a current Claude model: adaptive thinking with an effort for thinking levels above `off`, and no thinking settings at all at `off` (Claude 5.5 models refuse an explicit "disabled"). `durable.stream.cacheRetention` sets the cache breakpoints on the system prompt, the tools and the newest message: `short` (the default) is ephemeral, `long` asks for an hour, `none` sends none. Session usage counts cache reads and writes apart, in `cacheRead` and `cacheWrite`, and `totalTokens` includes them. agent-pi sends no `anthropic-beta` flags on these entries.

Claude 5.5 still thinks at `off`, and the thinking counts against the output cap. So when the `progressModel` is on this wire, the acknowledgement asks for low effort and gets 1024 more output tokens than its 100, which keeps it from spending the whole cap thinking and showing nothing.

## Prompts and profiles

The system prompt is assembled in a fixed order, and providers cache it as a prefix, so earlier parts should change
least:

1. `instructions` from the config, in order.
2. Each plugin's `instructions` sections, in plugin order.
3. The skill index (names and descriptions of all skills).
4. The session profile's `instructions`.

Every part renders once per session and stays the same from request to request. Do not put the time, a counter, or
anything else that changes per turn into a section; that breaks the provider cache on every request. Per-request
context goes in a `beforeModelRequest` hook instead (see [Plugins](#per-request-context)).

A **profile** is a kind of session, chosen by the client at `session.create({ profile })`. Typical apps have a
reasoning `chat` profile and a fast `voice` profile:

| Field | Default | Effect |
|---|---|---|
| `model` | required | A key of `models` |
| `thinkingLevel` | `off` | `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` |
| `instructionsFile` | none | The profile's prompt section, e.g. "short spoken sentences, no markdown" |
| `alwaysOnTools` | `[]` | Tool patterns offered from the start and never evicted |
| `maxActiveTools` | `32` | Most tools offered at once |
| `preload` | `{ maxTools: 0, minScore: 4 }` | Activate likely tools from the user's words before the model runs |
| `speech` | `false` | Emit `speech` events: complete, markdown-free sentences for TTS |
| `thinkingEvents` | `false` | Emit `thinking.delta` events |
| `expert` | none | `{ model, thinkingLevel }`: offer `consult_expert`, which asks a stronger model in a child conversation |

## Sub-agents

A sub-agent takes a task in a child conversation with its own model, instructions, and tools, so long or noisy work
stays out of the main context. Declare it at the top level of the config:

```json
"subagents": {
	"research": {
		"description": "Research a question across CRM and tickets. Give it the full question; it cannot see this chat.",
		"model": "smart",
		"thinkingLevel": "medium",
		"instructionsFile": "../prompts/research.md",
		"tools": ["crm_*", "search_tools"],
		"timeoutMs": 120000
	}
}
```

It becomes the catalog tool `agent_research`, which takes a `task`. Offer it like any tool: `alwaysOnTools`, a skill's
`tools`, or search. `tools` is the child's starting set, and empty means none. A child cannot delegate further, and
`limits.maxSubagentsPerSession` (default 3) caps how many run at once. `session.get` lists a session's `subagents`; a
client can read those ids with `session.get` and the `GET` event stream, but cannot drive them. The server name `agents`
is reserved. See [delegation.md](../delegation.md) for the design.

With `"background": true`, the tool returns at once and the child reports when its turn ends, waking the parent if it is
idle. The parent gets `task_send`, `task_list`, and `task_stop`, and the child `task_note`. `idleTtlMs` and
`maxLifetimeMs` bound a task, `limits.maxBackgroundRunsPerUser` (default 3) bounds child runs per user, apart from
`maxConcurrentRunsPerUser`, and `limits.maxTasksPerSession` (default 5), `limits.maxUnattendedRuns` (default 10), and
`limits.maxUnattendedTokens` (default 1000000) bound a session. `session.get` gives what tasks spent as `taskUsage`, apart
from `usage`. A profile with `"taskReports": "note"` holds reports for the next user input, as a voice agent may want.
Clients read `tasks` from `session.get` and `task.updated` events; a woken run streams only to a `GET` stream, so a client
that wants unprompted answers must hold one. See [async-tasks.md](../async-tasks.md).

## Offering an agent over MCP

An agent can offer itself to MCP clients and other agents. Set `mcpEndpoint`:

```json
"mcpEndpoint": {
	"tools": [{ "name": "ask_assistant", "description": "Ask the assistant about accounts.", "profile": "chat" }]
}
```

`/mcp` (or `path`) then serves Streamable HTTP behind the agent's authenticator. Each tool takes a `task`, runs it in a
one-shot session under the chosen profile, and returns the answer. Plugins, limits, and grants apply as on `/agent`.
Another agent calls it with an `mcpServers` entry; add `"agentContext": true` to keep its work in the caller's trace and
count hops. See [delegation.md](../delegation.md).

## Tools: MCP servers and the active set

Tools come from MCP servers and from plugins. All of them are registered; each session is **offered** only a small
active set, because hundreds of tool schemas per request are slow, expensive, and make the model choose worse.

A session's active set starts with `load_skill`, `search_tools`, `consult_expert` (when the profile has an expert),
and the profile's `alwaysOnTools`. It grows when:

- the model loads a skill (its `tools` patterns),
- the model calls `search_tools` (top BM25 matches over names and descriptions),
- the user's input matches before the model runs (`preload`, and skills whose `keywords` occur in the input),
- a plugin's `beforePrompt` routes the input (`activateTools`).

When it would exceed `maxActiveTools`, the least recently activated tools are evicted. Pinned tools never are.

**Configure MCP servers** in `mcpServers`:

```json
{
	"name": "crm",
	"transport": "http",
	"url": "${CRM_MCP_URL}",
	"headers": { "x-api-key": "${CRM_MCP_KEY}" },
	"include": ["list_*", "get_*"],
	"exclude": ["*_admin"],
	"callTimeoutMs": 30000
}
```

- Tools are offered as `<prefix><tool>`, with `prefix` defaulting to `<name>_` (`crm_list_accounts`); `""` offers bare
  names. Names are sanitized to 64 characters of `[A-Za-z0-9_-]`.
- `transport: "stdio"` takes `command`, `args`, `env`, `cwd` instead of `url` and `headers`.
- `auth: "grant"` calls the server over a per-grant connection carrying a token minted from the conversation's agent
  grant (in `tokenHeader`, default `Authorization`). The user's token never reaches the server. Runs continue while
  the user is offline, and resume after a restart from the grant ID stored on the session. It needs a `grants` section,
  which needs `auth.kind: "jwt"`. A rotated token gets a new connection, and the old one closes once its last call ends.
- `auth: "bearer"` is for an external service with its own API token. One shared connection sends
  `Authorization: Bearer <token>`. Give exactly one of `token` (usually `"${EXT_MCP_TOKEN}"`) or `tokenFile` (resolved
  against the config's directory). A file is re-read every few seconds and after a 401, so a rotated secret needs no
  restart. An empty token is a config error; to disable the server, set `url` empty instead. It does not combine with
  `tokenHeader`; for a service that wants another header, use `headers` with `auth: "static"`. The token is one
  identity on the far side, so everyone it serves shares that identity's data and rights. `tenants` lists the tenants
  allowed to share it, or `"*"` for all, and a call from any other tenant is refused. None listed means none.
  ```json
  { "name": "ext", "transport": "http", "url": "${EXT_MCP_URL:-}", "auth": "bearer", "token": "${EXT_MCP_TOKEN:-}", "tenants": "${EXT_MCP_TENANTS:-}" }
  ```
- An empty `url` turns the server off, so one config file can serve deployments with and without it.
- A server that is down at startup is retried with backoff; its tools join the catalog when it connects, and
  `tools/list_changed` re-lists them. The server never blocks startup or other servers.

**Tool patterns**, used by `alwaysOnTools`, skills, `include`/`exclude`, and `activateTools`, are `[server:]glob`:
`crm:list_*` is every `list_` tool of server `crm`; `get_weather` is that tool on any server; `crm:*` is all of `crm`.
A plugin's in-process tools are server `<plugin name>`, so an MCP server may share its plugin's name only when that
plugin has no in-process tools.

## Skills

A skill is task knowledge loaded on demand: the system prompt lists only skill names and descriptions, and
`load_skill(name)` returns the instructions and activates the skill's tools in the same call.

Put skills in `skillsDir`, as `<name>.md` or as a directory `<name>/SKILL.md` with extra files:

```markdown
---
name: customer-visit
description: Use when the user prepares for a customer visit or asks for an account briefing.
tools: [crm:get_account, "crm:list_*", "calendar:*"]
keywords: [visit, meeting, briefing, 拜访]
---

# Customer visit

1. Find the account with crm_get_account. If several match, ask which one.
2. List open opportunities and the last three activities.
3. For pricing rules, call load_skill with file "references/pricing.md".
```

- `name` matches `[a-z][a-z0-9_-]*`; `description` says **when** to use the skill, since that is all the model sees
  until it loads it.
- `tools` are patterns; tools that appear later (a server connecting late) are activated for sessions that loaded the
  skill before their next input.
- `keywords` trigger preloading of the skill's tools when the input contains one (with `preload.maxTools > 0`), so the
  model can call them in its first response without loading the skill.
- A directory skill's other files are readable with `load_skill({ name, file })`; paths outside the directory are
  refused.

Plugins can contribute skills in code with `skills: [parseSkill("inline", markdown)]`.

## Plugins

A plugin is an object of optional members, made with `definePlugin()`. Plugins run in the order of the config's
`plugins`, then any passed to `runAgent` in code; each hook sees what earlier plugins did. Put input sanitizers first.

```
startup:   register(container) ─► services built ─► setup(host) ─► unfinished runs resume ─► listen
request:   authenticate ─► session.create: sessionCreated
input:     beforePrompt ─┬─ reply ─► written to the transcript, no model
                         ├─ reject ─► 422
                         └─ input', tools ─► model: beforeModelRequest ─► model ─► afterModelResponse ─► onFinalAnswer
                                             tools: beforeToolCall ─► execute ─► afterToolCall
settled:   afterRun (background)
events:    mapEvent per client event
shutdown:  dispose (reverse order)
```

The full member list is in the [README's plugin reference](../../README.md#plugin-reference) and the doc comments of
`AgentPlugin` (`packages/agent-pi/src/plugins/types.ts`). The recipes below cover the common jobs.

### Ready-made plugins

`agent-pi/plugins` holds plugins that are not tied to one agent. Nothing loads them unless a config lists them, and
`options` take `${VAR}` like any config value. Paths in them are relative to the config file:

```json
"plugins": [
	{ "use": "guardrails" },
	{ "use": "shortcuts", "options": { "faqFile": "../content/faq.json", "assistantName": "Max" } },
	{ "use": "clock", "options": { "timeZone": "${BUSINESS_TIME_ZONE:-Europe/Berlin}" } },
	{ "use": "audit" }
]
```

| Plugin | Options | Does |
|---|---|---|
| `guardrails` | | Removes card numbers from user input and tool results. List it first, so later plugins see redacted text |
| `shortcuts` | `faqFile`, `assistantName` | Answers bare greetings (in English, naming `assistantName`) and FAQ matches without the model |
| `clock` | `timeZone` | Adds the current time to each model request |
| `audit` | | Logs one line per session and per settled run |

To share a plugin between agents, add it under `packages/agent-pi/src/plugins/library/` and to `builtinPlugins` in that
folder's `index.ts`. Config can only select plugins from this catalog; it cannot name a file to load.

### Persona and fixed instructions

```ts
import { definePlugin } from "agent-pi";

export const persona = definePlugin({
	name: "persona",
	instructions: [
		{ name: "persona", render: "You are Max, the order desk of Acme. Answer in the user's language." },
		// Rendered once per session from its profile and metadata; keep it stable within a session.
		{ name: "channel", render: ({ profile, metadata }) => (profile.speech ? `Caller region: ${metadata?.region ?? "unknown"}.` : undefined) },
	],
});
```

Prefer prompt files in the config for plain text; use plugin sections when the text depends on code, the profile,
or `session.create` metadata.

### In-process tools

```ts
import { defineTool, definePlugin, Type } from "agent-pi";

const orderStatus = defineTool({
	name: "order_status",
	description: "Status and delivery date of one order, by order number.",
	parameters: Type.Object({ orderId: Type.String({ description: "Order number, digits only." }) }),
	// A read: safe to run again if the process crashed mid-call. Leave the default ("unsafe") for writes.
	replay: "safe",
	execute: async (args) => {
		const order = await orders.get(args.orderId);
		if (order === undefined) return { isError: true, output: [{ type: "text", text: "No such order." }] };
		return { output: [{ type: "text", text: `${order.status}, arriving ${order.eta}` }] };
	},
});

export const orderDesk = definePlugin({ name: "orders", tools: [orderStatus] });
```

The tool joins the catalog as server `orders`, so skills, search, and preloading find it. To offer it always, add
`"orders:*"` to a profile's `alwaysOnTools`. Tool names must be unique across all servers and plugins.

Inside `execute`, the second argument is the tool API: `api.conversationId` identifies the session (use
`host.session(api.conversationId)` from `setup` to reach its user, state, and history), and `api.commit()` writes
durable state in the tool's own step.

### Answering without the model

`beforePrompt` decides about each input before the model sees it:

```ts
export const shortcuts = definePlugin({
	name: "shortcuts",
	beforePrompt: async (turn) => {
		const match = /order (\d+) status/i.exec(turn.text);
		if (match) return { reply: await describeOrder(match[1]!) }; // no model call
		if (/refund/i.test(turn.text)) return { activateTools: ["billing:*"] }; // route: offer these tools now
		if (turn.text.length > 2000 && turn.profile.speech) return { reject: "Please keep it shorter." }; // 422
		return undefined; // pass on unchanged
	},
});
```

- `{ reply }` writes the user's input and the reply into the transcript, so the model sees the exchange in later
  turns, and clients receive it like a model answer (`message.end` carries `source: "<plugin>"`). The result has
  `placement: "queued"` when the session was busy; the exchange then enters the transcript after the current run.
- `{ input }` rewrites the input for later plugins and the model (redaction, normalization).
- `{ note }` does the same for `turn.note`, what a client told the model about this turn. It is apart from `input` and
  `text`, so it cannot trip a shortcut, but it reaches the model, so a plugin that filters input should filter it too.
- The first `reply` or `reject` ends the chain.
- A retried prompt with the same `requestId` gets the first outcome back, without running `beforePrompt` again. Side
  effects in `beforePrompt` therefore run once per `requestId`, but they do run for every distinct input; keep them
  idempotent or move them to `afterRun`.

### Per-request context

Context that changes per turn (time, the user's cart, a feature flag) belongs in `beforeModelRequest`, which edits
the messages of one request and stores nothing:

```ts
export const clock = definePlugin({
	name: "clock",
	beforeModelRequest: async (messages, ctx) => {
		// memo: the same value if this request is replayed after a crash.
		const now = await ctx.memo("now", () => new Date().toISOString());
		const note = { role: "user" as const, content: `<now>${now}</now>`, timestamp: 0 };
		const last = messages.findLastIndex((message) => message.role === "user");
		return [...messages.slice(0, last), note, ...messages.slice(last)];
	},
});
```

Insert such notes **before** the latest user message: a note after it tends to get answered instead of the user.

### Guardrails around the model and tools

```ts
export const policy = definePlugin({
	name: "policy",
	beforeToolCall: (call, ctx) =>
		call.name === "billing_refund" && !ctx.principal?.scopes.includes("refunds") ? { block: "Refunds need a supervisor." } : undefined,
	afterToolCall: (_call, result) => redactResult(result), // before the result is stored or seen
	onFinalAnswer: (answer) =>
		mentionsCompetitor(answer) ? { continue: "Rewrite the answer without naming other vendors." } : undefined,
});
```

`onFinalAnswer` with `{ continue }` sends the model a correction instead of ending the run. Make sure a correction
can satisfy the check: a guardrail the model cannot pass keeps sending it back, and every round is another model call.

### Session lifecycle, history, and state

```ts
export const greeter = definePlugin({
	name: "greeter",
	sessionCreated: async (session) => {
		await session.state.set({ greetedAt: Date.now() });
		await session.history.say(`Hi ${session.userId}, how can I help?`);
	},
	sessionClosed: async (session) => crm.closeInteraction(session.sessionId),
	afterRun: async (run) => analytics.track(run.userId, { answeredBy: run.answeredBy, status: run.status }),
});
```

- `history.say(text)` adds an assistant message the model did not write; clients receive it like an answer.
- `history.exchange(input, answer)` adds a user turn and its answer.
- `history.record(type, data)` adds an `app.record` entry for UIs and audits; the model never sees it.
- `state` is this plugin's durable JSON for the session (`get`/`set`).
- While the session is busy, history writes are queued and placed at the next turn boundary.
- Failures in `sessionCreated`, `sessionClosed`, and `afterRun` are logged, not raised. To refuse sessions, reject the
  caller in `authenticate`.

### Background work and webhooks

`setup(host)` runs once, after services are built and before the server listens. Keep `host` to reach sessions from
outside a request:

```ts
import { createServer, type Server } from "node:http";
import { type ConversationId, definePlugin } from "agent-pi";

export function shipping(options: { readonly port: number }) {
	let server: Server | undefined;
	return definePlugin({
		name: "shipping",
		setup: (host) => {
			server = createServer(async (req, res) => {
				const event = JSON.parse(await body(req)) as { conversationId: ConversationId; orderId: string };
				const session = await host.session(event.conversationId);
				await session?.history.say(`Good news: order ${event.orderId} has shipped.`);
				res.writeHead(204).end();
			}).listen(options.port);
		},
		dispose: () => new Promise<void>((resolve) => server?.close(() => resolve())),
	});
}
```

Store the `conversationId` (from `SessionContext.conversationId` or a tool's `api.conversationId`) when you start
the background job, not the public session id.

### Custom JSON-RPC methods

```ts
export const cart = definePlugin({
	name: "cart",
	rpc: {
		"cart.get": async (_params, ctx) => {
			const session = await ctx.session(); // the caller's own session; 404 otherwise
			return (await session.state.get()) ?? { items: [] };
		},
	},
});
```

Methods are served on the same endpoint and auth as the core methods, whose names cannot be reused.

### Authentication hooks

`authenticate` runs after the token is verified, for every request:

```ts
export const entitlement = definePlugin({
	name: "entitlement",
	authenticate: async (principal) => {
		if (!(await billing.isActive(principal.tenantId))) throw new AuthError(403, "inactive", "Subscription inactive.");
		return { ...principal, scopes: [...principal.scopes, ...(await roles.of(principal.userId))] };
	},
});
```

Throw `AuthError(401 | 403, code, message)`. Any other error rejects with 403.

### Shaping client events

`mapEvent` sees every client event and may change it, split it, or drop it (`null`). It is synchronous and runs per
event, so keep it cheap:

```ts
export const pronunciation = definePlugin({
	name: "pronunciation",
	mapEvent: (event) => (event.type === "speech" ? { ...event, text: event.text.replaceAll("SQL", "sequel") } : undefined),
});
```

### Replacing core services

`register(container)` runs before anything is built. Rebind or wrap a core service, or bind your own for other
plugins:

```ts
export const CrmClient = token<Crm>("crm");

export const infrastructure = definePlugin({
	name: "infrastructure",
	register: (container) => {
		container.bind(CrmClient, () => new Crm(process.env.CRM_URL!));
		container.decorate(Services.authenticator, (inner) => withAuditLog(inner));
	},
	setup: async (host) => {
		crm = await host.container.get(CrmClient);
	},
});
```

Core tokens are `Services.authenticator`, `storage`, `models`, `profiles`, `skills`, `log`, `mcpTransport` (rebindable
in `register`), and `catalog`, `harness`, `config` (read in `setup`).

## Durability rules for plugin code

Sessions, runs, and tool calls are durable: after a crash or deploy, the next process continues unfinished runs.
That shapes what hook code may do.

- **Model and tool hooks may run twice.** `beforeModelRequest`, `afterModelResponse`, `onFinalAnswer`,
  `beforeToolCall`, and `afterToolCall` run inside durable task phases that replay after a crash. Keep them
  deterministic; compute changing values with `ctx.memo(name, compute)`, which returns the stored value on replay.
  Their `ctx.state` is read-only.
- **Tools declare whether they may rerun.** `replay: "safe"` reruns an interrupted call on recovery; the default
  `"unsafe"` reports the call as interrupted instead, so a payment or an email is never sent twice.
- **Unfinished runs resume after `setup()`.** Hooks of a resumed run can rely on services from `setup`, but not on a
  live request: `ctx.principal` is undefined until the user calls again.
- **Sections are rendered from durable state**, not from in-memory variables, so they come out the same after a
  restart.

## Testing

`agent-pi/testing` starts the real harness and HTTP transport on a random port with a scripted model, in-memory
storage, static tokens (`TOKENS.alice`, `TOKENS.bob`), and optional in-memory MCP servers. Test plugins through the
protocol, the way clients use them:

```ts
import { fauxAssistantMessage, fauxText, fakeMcpServer, rpc, rpcStream, startTestAgent, type TestAgent, TOKENS } from "agent-pi/testing";
import { afterEach, expect, it } from "vitest";
import { plugins } from "./my-plugins.ts";

let running: TestAgent | undefined;
afterEach(() => running?.close());

it("answers order status without the model", async () => {
	running = await startTestAgent({ plugins });
	const { sessionId } = (await rpc(running.url, TOKENS.alice, "session.create")).body.result!;
	const answer = await rpc(running.url, TOKENS.alice, "session.prompt", { sessionId, input: "order 42 status" });
	expect(answer.body.result).toMatchObject({ answeredBy: "shortcuts" });
	expect(running.faux.state.callCount).toBe(0);
});

it("calls the CRM tool the model picks", async () => {
	const crm = fakeMcpServer([{ name: "get_account", description: "Get an account.", call: () => ({ name: "Acme" }) }]);
	running = await startTestAgent({ plugins, mcp: crm, config: { /* AppConfig overrides */ } });
	running.faux.setResponses([
		fauxAssistantMessage([fauxText("Looking it up.")]), // or (context) => message, to inspect the request
	]);
	// ...
});
```

- `startTestAgent({ plugins, config, skills, mcp, tokensPerSecond })`: `config` overrides `testConfig()`; `mcp` is
  served as server `crm`; `tokensPerSecond` slows the faux model to test streaming, steering, and barge-in.
- To test the agent as it ships, pass your own config and the runtime's catalog. Every model in it becomes the faux
  model, and storage and auth stay the test ones; set the port, or the test binds the configured one:
  `startTestAgent({ pluginCatalog: builtinPlugins, config: { ...loadConfig(path), port: 0, host: "127.0.0.1" } })`.
- `faux.setResponses([...])` scripts model responses in order; a function step receives the request context, which is
  how tests assert what the model saw (`context.messages`). `faux.state.callCount` counts model calls.
- `rpcStream()` collects an SSE response; `events(messages)` extracts the event bodies; `waitFor(check)` polls.

Run `npm test` for everything, `npm run check` to typecheck.

**Smoke test against a real model.** Unit tests use a scripted model; before shipping, run the app against a real
gateway. The assistant's smoke test starts the app from the checkout and checks auth, model turns, plugin replies,
retries, guardrails, voice streaming, barge-in, limits, disconnects, and close:

```bash
LLM_BASE_URL=http://localhost:7200/v1 npm run smoke          # starts the assistant with .env.eval's model settings
AGENT_URL=https://staging.example.com/agent AGENT_TOKEN=... npm run smoke   # an agent that is already running
```

Its checks rely on the assistant's plugins; copy `apps/assistant/scripts/smoke.ts` into a new app and adapt the
plugin-specific checks.

## Deploying

One image holds every agent. The root `Dockerfile` copies the harness sources and all of `apps/`, and runs the shared
runtime as the unprivileged `node` user. `AGENT_CONFIG` picks the agent, so deploying another agent is another
container of the same image, with its own config path and volume:

```yaml
  my-agent:
    build: { context: . }
    environment:
      AGENT_CONFIG: /app/apps/my-agent/config/agent.json
      AGENT_INSTANCE_ID: replica-1
    volumes:
      - my-agent-data:/data
```

An agent with its own entry point overrides the image's command, such as
`command: ["node", "--disable-warning=ExperimentalWarning", "apps/my-agent/src/main.ts"]`. Logs carry `agent`, and
traces use it as `service.name` unless `OTEL_SERVICE_NAME` is set.

- **State**: the SQLite file lives on a volume (`AGENT_DATA_DIR=/data`). Losing it loses sessions. A file has one owner:
  a second process on it is refused at startup with `is in use by another process`, and another agent with
  `storage belongs to agent`. The lock is `<file>.lock` beside it, needs a local filesystem, and is released if the
  process dies, so a crash never blocks the restart.
- **Probes**: `GET /healthz` (process up), `GET /readyz` (listening, not shutting down, durable has not failed; the
  detail lists MCP server states). Neither needs auth.
- **Storage failure**: durable treats any storage error as fatal. `/readyz` turns 503 and `runAgent` drains and exits 1,
  so run it under a restart policy. Unfinished runs resume in the new process.
- **Crash loops**: a task cut off `durable.restartLimit` times in a row (default 5) without progress is parked and logged
  as `durable.task_parked`. Its session stays busy and `session.get` shows `parked`. `session.retry` runs the session's
  parked tasks again; `session.cancel` and `session.interrupt` give up on them.
- **Shutdown**: SIGTERM ends event streams (clients reconnect), finishes commits, and closes storage. Give it time
  (`stop_grace_period: 30s`); unfinished runs resume on the next start.
- **Scaling**: storage has one owner process, so run N replicas each with its own volume and `AGENT_INSTANCE_ID`.
  Session ids are `<agent>.<replica>.<n>`; a process receiving another's id answers 421 with an `Agent-Instance` header,
  so a gateway routes by everything before the last dot. Storage from before agents had names also accepts its old
  `<replica>.<n>` ids, and answers with the new form.
- **Auth**: use `AUTH_KIND=jwt` in production; static tokens are for development.
- **Browsers**: set `ALLOWED_ORIGINS` to your web origins; requests with any other `Origin` are refused.

## Calling the agent from a client

The [README](../../README.md#protocol) has the full method and event tables. The behaviors clients most often get wrong:

- **Send a `requestId`** with every `session.prompt`, `session.steer`, and `session.interrupt`, and reuse it when
  retrying after a network error. The retry returns the first outcome instead of asking twice.
- **A `turnId` is optional**: send one (param or `X-Turn-ID` header) to correlate your own logs with the model gateway's
  audit log; otherwise it is generated on arrival and returned in every result. See the README for `identityHeaders`.
- **Choose `whenBusy`** for input that arrives while the agent works: `followUp` (default, answered after the current
  run), `steer` (joins the current run after its tool round), or `reject` (409).
- **Barge-in is `session.interrupt`**, not `steer`: it stops the current answer at once and answers the new input.
- **Keep one `GET /agent` event stream** per session for events outside your own requests (queued plugin replies,
  proactive `history.say` messages, other devices), and reconnect with `Last-Event-ID`. A stream that cannot resume
  starts with a `snapshot` event.
- **Voice clients speak `speech` events**, not `text.delta`: they are complete sentences without markdown. Play a
  filler on `tool.started` for slow tools such as `consult_expert`.
- **Handle 429** (`Retry-After`), **409** (busy with `whenBusy: "reject"`), **404** (unknown, closed, or someone
  else's session), and **421** (another replica's session).

## Checklist

Before shipping a new agent:

- [ ] `agent` is set and unique, and the agent has its own volume.
- [ ] Secrets come from the environment; `config/agent.json` has only `${VAR}` references.
- [ ] Prompt sections are stable within a session; per-turn context is in `beforeModelRequest`.
- [ ] Skill descriptions say when to use the skill; tool patterns match real tool names (`npm test` with a fake server).
- [ ] Profiles cap `maxActiveTools`; voice profiles set `speech` and a fast model.
- [ ] Plugins that write externally do it in `afterRun`, `sessionClosed`, or an `unsafe` tool, not in replayable hooks.
- [ ] Tools that change data keep the default `replay: "unsafe"`.
- [ ] Plugin tests run against `startTestAgent`; `npm run check` and `npm test` pass.
- [ ] The smoke test passes against the real model gateway.
- [ ] Production uses JWT auth, a volume for `/data`, a unique `AGENT_INSTANCE_ID` per replica, and `ALLOWED_ORIGINS`.
