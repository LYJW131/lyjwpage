---
name: anthropic-region-block-visitor-ip
description: Homepage chat Claude tiers 403 "Request not allowed" = Anthropic region block by the visitor's own IP (HK/CN), not key expiry; egress DO can't avoid it since Cloudflare 2026-10-30
metadata:
  type: project
---

2026-11-12 (thread「查与神对话调 Claude 失败」): lyjw saw Claude tiers fail and suspected an expired key. Not the key: same `ANTHROPIC_API_KEY` returns 200 on cron `GET /v1/sessions`. Production `[god-chat] stream failed` logs for `POST /v1/messages` show HTTP 403 with nested JSON body `{"error":{"type":"forbidden","message":"Request not allowed"}}` in 1–26 ms.

Joining each Anthropic call to its `/api/chat` by traceId: visitor `request.cf.country` US → always 200 (even via HKG colo); HK or CN → always 403, whether the `AnthropicEgress` DO ran in KIX or wnam. Matches Cloudflare changelog 2026-10-30 (Worker subrequests to BYOIP hosts keep original client signals). lyjw's 11-10 tests were from a US IP; 11-12 from HK.

**Why:** the egress DO no longer changes who is blocked; this is Anthropic's region policy applied to the real visitor. Don't build ways around it.
**How to apply:** for "chat Claude 失败" first check visitor country vs status (Observability, traceId join) before suspecting keys. lyjw tests Claude tiers from a supported-region exit. lyjw decided (2026-11-12): drop the egress DO, keep the model, and show clear region-block copy (`workers/ai/src/chat/handler.ts#REGION_BLOCKED_TEXT`) only for Anthropic 403 `forbidden` / `Request not allowed` responses. Because wrangler (4.149–4.161) rejects `deleted_classes` for a class that arrived via `transferred_classes` (`Cannot apply deleted_classes migration to non-existent class AnthropicEgress`), `workers/ai/src/retired.ts` keeps an empty exported `AnthropicEgress` class without a binding or delete migration. Related: [[chat-tiers]], [[do-physical-locations]].
