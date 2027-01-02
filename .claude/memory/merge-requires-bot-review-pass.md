---
name: merge-requires-bot-review-pass
description: Bot-review merge gate for lyjwpage PRs that substantially change code logic (UI, docs, skills, small changes skip it): fix or answer every bot finding, re-check after the last push
metadata:
  type: feedback
---

lyjw (2026-10-13): "以后也注意一下 不只是ci 还要看pr讨论区的机器评审".

**Scope (lyjw 2026-10-13 12:24Z):** only PRs that substantially change code logic wait for bot reviews. UI, docs, skills and small changes merge as soon as CI is green ("别这么死板"). Encoded in HUMAN.md and the lyjwpage-verify skill (#230).

Rule for every PR in scope:
- Read all of `get_comments`, `get_reviews` and `get_review_comments`. Codex (`chatgpt-codex-connector`) reviews PRs; `claude-code-review.yml` was removed on 2026-11-25 SGT after `CLAUDE_CODE_OAUTH_TOKEN` broke (Cursor Bugbot was turned off earlier).
- lyjw disabled automatic Devin PR reviews on 2027-01-02 (UTC+8). Skip the Devin reminder in `pr-gate` without waiting, requesting a review or counting it as a pass. This decision concerns the GitHub integration only.
- Each finding needs one of two outcomes: a pushed fix, or a reply on that thread saying why it stays. Resolve the threads that were fixed.
- A blocking finding that is a real bug (🟥 / P0–P1 / security) blocks the merge until fixed or lyjw agrees on a decision card; an edge case stays non-blocking whatever its label.
- After the last push, wait until the bots have reviewed the current head, then re-check everything. Exception (lyjw 2026-10-20, after #500 sat ~80 min): a follow-up push that only touches docs/comments/skills needs no Codex re-review; a code push waits at most 15 min, then merge and note "Codex didn't re-review".
- Some bots post only after ready_for_review (PR #200 merged with two Devin threads posted 2 min after it went ready). Codex reports "no findings" as a summary table with no threads.
- Cursor Bugbot is turned off (out of quota, lyjw 2026-10-13 17:39Z): don't wait for it or mention it. Any other bot that could not run is reported as not run, never counted as a pass.
- Bot findings are claims to judge, not orders (lyjw: "它说的不一定是完全必要的 你得自己判断"). Trace a real path to the failure and weigh the fix's cost. Fix only what is worth it, and reply with the reason on the rest.
- Codex budget is tight (lyjw: "最多跑三轮 再多就不管了"). Allow at most 3 Codex rounds per PR. Codex also reviews automatically on every new push (trigger "New commits"; seen on PR #211, 2026-10-13), so each push spends a round. Batch fixes into one push, and don't add "@codex review" on top. After round 3, stop waiting for it and ignore later automatic runs, and note the last commit Codex reviewed.

**One command (#437):** `NODE_USE_ENV_PROXY=1 node scripts/pr-gate.ts --pr N [--no-judge]` reads every machine-checkable gate as JSON (required `check` present, failing/pending checks, expected Workers Builds = success, unresolved threads, Codex rounds, the legacy Devin reminder, receipt; `claude` removed from `ONCE_PER_PR_REVIEWERS` on 2026-11-25). Run it on every PR wake instead of paging comments; `ready` excludes lyjw's UI OK.

**Why:** lyjw wants bot review feedback treated as a merge gate, not just CI checks.

**How to apply:** the daily routine's step 9 encodes this ([[lyjwpage-daily-review-routine]]). Apply the same gate in any other thread that drives a PR to merge.

**Convergence rule (lyjw 2026-10-28 03:18 SGT「来来回回评好几次…每次都抓一点边缘情况…没有必要」):** in #690–#727 ~85% of review-driven fix commits were edge cases or wording, and each fix push re-triggered Devin/Codex/verifier into rarer cases (#717, #704, #697). Supersedes lyjw's 10-23 decline of these speedups. Now: fix only what breaks under the change's intended use; reply「边缘情况，不改」to rare-input/timing/defensive findings whatever their severity; docs/wording fixes ride along, never their own push. One review-fix push: wait for the first batch (Codex, receipt), fix all at once; after that only real bugs, then merge. Verifier prompt now marks edge/doc mismatches PASS with「另：」; REVIEW.md tells bots edge cases are one optional item, never blocking. Encoded in `lyjwpage-verify` §3, REVIEW.md, HUMAN.md §5.4. Related: [[no-edge-case-hardening]].
