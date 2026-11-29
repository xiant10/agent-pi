---
title: "Anthropic Messages live check"
audience: contributor
kind: record
status: record
summary: "api: anthropic-messages checked against a local ai-gateway and a real Claude model on 2026-11-28."
---

# Anthropic Messages live check

2026-11-28. agent-pi from the `feat/anthropic-messages-api` branch, run in process, with one `openai-compatible` model entry set to `"api": "anthropic-messages"`, `modelId: claude-haiku-5-5`, `identityHeaders: "gateway"`, and the base URL of a local `ai-gateway-llm` serving `/v1/messages` in front of a real Claude model. The agent had one tool, `weather`, and about 12,000 tokens of instructions so prompt caching applies. Each check was read back from the gateway's audit records.

| Check | Result |
| --- | --- |
| Thinking `off`, a turn that calls the tool | pass: 2 calls to `/v1/messages`, neither with a `thinking` field, answered |
| The second round reads the cache | pass: cache reads per call 0, then 11,817 |
| Session usage matches the gateway | pass: 23,774 tokens in `session.get` and in the gateway's audit |
| Thinking `medium` across a tool round | pass: `output_config.effort: medium`, and the reply's signed thinking block sent back in the next request, which answered 200 |
| Restart mid-turn, while the tool runs | pass: the resumed turn's request carried the signed thinking block from before the restart, answered 200 |
| Compaction | pass: with a 16,000-token context window, the third turn compacted through `/v1/messages` and every call answered 200 |

Found on the way, now covered by tests: the Anthropic SDK inside pi-ai posts to `/v1/messages?beta=true`, which the gateway takes as `/v1/messages`; and compaction after a "prompt is too long" refusal needs a conversation with something older than `keepRecentTokens` to cut.
