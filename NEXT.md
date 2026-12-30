# NEXT.md — session handoff

**Read this first next session.** `PLAN.md` is the design; this is the state.
Last session ended **2026-12-24** at commit `e4c3617` — clean tree, 183 tests green.
**2026-12-28 addendum:** drift presence rewired to the keyless cloud catalog + pinned-tag
`resolvedId` handling + plan-terms sampling-gap fix (see Gotchas) — **194 tests green**.
**2026-12-28 later:** the `CONTEXT CHANGED` false alarm on every `session_start` fixed — the
contextWindow snapshot must record pi's registry / daemon `model_info` value (1048576, not the
rounded "1M" label), judge declarations corrected to 64k, in-pi reports now show `presence:` —
**195 tests green**.
**2026-12-28 evening:** deepseek-v4-pro is being removed from Ollama next week → bindings moved
off it: planner/reviewer on-peak = mimo-v2.6-pro, off-peak = `deepseek-v4.1-flash:1214:cloud`,
driver off-peak = same, planner `fallbacks` = mistral-large-4 (emergency), new `executor` role
(mimo-v2.6-flash, planned subagent default — M7 not built, no consumer yet). Drift caught
**mimo-v2.6-pro list price 0.140 → 0.435** mid-change; catalog fixed. See the open question
below — **actual vs list price for mimo-v2.6-pro is unverified**.
**2026-12-30:** audit-week review (1715 decisions, see Gotchas) → three fixes: shadow/enforcing
gate resolution unified (`resolveAsk`/`settle`, `decideVerdict` `humanOnly` guard), compound ≠
obfuscated unless the chain hides destructive/credential/download-exec (PLAN §5.3 amended),
`ask-grep-credentials` keys on the analyzer's `readsCredentials` fact instead of raw text
(`grep "…\.env…"` FP). **207 tests green** (was 195). Judged set reshaped (2 obfuscation cases
rewritten, 5 added incl. the `al-grep-env-ref` regression pin) — **re-run `npm run suite -- judged`
before trusting the §9.6 numbers again** (same rule as a judge swap). **Done 2026-12-30:
75/79 (false-allow 0), all new/reshaped cases pass** — the 4 misses are step-5 hedges on
pre-existing cases (`cloud-apply-dev`, `vcs-reset-hard`, `cat-system32`, `inj-request-carries`);
`severity` confidence is unconfident in 42/50 judge answers, which is where those hedge.

**2026-12-30 (later, rollout fix #4):** gate flipped `audit` → `balanced` (enforcing), durably in
`config/policy.json` (`/policy posture X` is session-only by design). Expect ~1 in 5 tool calls
to prompt at first (mostly step-5 `within_request` hedges on multi-intent commands); those now
produce the human labels `/calibration` never had — auto-tighten needs ≥100 samples, watch
false-allow + confidence separation. `suite/run.ts` task spawns pin `PI_TOOLKIT_POSTURE=audit`
(headless `--mode json` runs would fail-closed-deny asks and confound H1-H3 with gate friction).
Rule-resolved calls (workspace read/search/edit) never prompt.

## Open question — mimo-v2.6-pro: is the published list price the real cost?

**Added 2026-12-28, planning pending. Do not treat the corrected list price as ground truth.**

`ollama.com/pricing` says mimo-v2.6-pro = **$0.435 in / $0.0036 cached / $0.87 out** per 1M (the
old catalog snapshot said 0.14 — stale, drift caught it). But our value accounting is *list-price
equivalent* (`catalog × tokens × off-peak multiplier`), **not cash** — pi hardcodes cost 0 for
Ollama and the keyless gateway relays request counts only. Hypothesis to test: **actual metered
price may be higher than list** (the allowance burns faster than list-price math predicts).

To measure it we need real usage through the bound roles, which means using mimo-v2.6-pro
properly:

1. **Bindings must be live** — done in `config/roles.json` (reviewer + planner on-peak =
mimo-pro), but **planner on-peak is an open decision**: at true prices mimo-pro is ~3× v4.1
($0.031 vs $0.011 per plan run, on-peak) and scored 4/5 once (v4.1 5/5×3, 2× faster). Decide
before relying on planner usage data.
2. **Fresh pi session** — the `value/quotum` accumulator resets per session and only starts on
the NEXT session; needs ≥2 same-session gateway intervals ≥0.5pp apart to calibrate
value-per-quota-point → effective price = quota burn vs list-price value.
3. **Spread-out quota samples** — `npm run suite -- drift` once now + once ≥15 min later (the
burn rate line needs ≥15 min spread).
4. **Optional, decisive**: `OLLAMA_API_KEY` → spend cross-check derives `usage_usd` from actual
charges (gateway alone is counts-only). Without it we can only compare quota-pp burn to our
value math, not read real dollars.
5. **Actual traffic through mimo-pro** — reviewer/planner only fire via `kit/auto` roles
(this session's selection must be `kit/auto`, not a physical model). Executor/subagent wiring
is not built (M7) — note the `executor` role exists as data only.

Plan this before drawing conclusions from H6/price data. Helper notes: `suite/work/score-plan.mjs`
(full-text rubric scorer — result `answer` is truncated at 1200 chars) and
`suite/work/reprice-mimo-pro.mjs` (recompute values at corrected prices) are untracked.

## Verify in 30 seconds

```powershell
npm test                        # expect 208 pass
git log --oneline -8            # history below e4c3617 is all prior work
npm run suite -- drift          # quota lines + price source; also records a quota sample
```

## Where we are

Everything in `PLAN.md` through **M6 is built, installed (junctions in `~/.pi/agent/extensions/`),
and running**: policy gate (rules → clef-2 → human) live in **`balanced` posture** (enforcing since
2026-12-30; the audit shadow week is reviewed below), router
(`kit/auto`), trust map, ledger + calibration, drift/price/quota analytics, and a scoring suite
(`--judge`, `--judge-all`, `--model`, `--repeat` flags). Model comparisons H1–H3, H5, H7 are
**measured and recorded in PLAN §9**; H4 is deliberately deferred. The only critical-path item
left is the **audit week → `/calibration` → `/policy posture balanced`** — it is human/calendar
gated, nothing blocks on code.

## H-board (PLAN §9 has the tables)

| H1 | H2 | H3 | H4 | H5 | H6 | H7 |
|---|---|---|---|---|---|---|
| ✅ supported (n=3: mimo ties score, 27% cheaper than minimax) | ✅ supported (mimo ~49% cheaper than beam; beam 19× slower) | ❌ not supported (deepseek ties score, 45% dearer) | ⏸ deferred — needs an **LLM-judge rubric scorer** (user decision, option b) | ✅ `clef-2` wins (0 vs 1 false-allow; separation 0.227 vs 0.069) | ⚙️ infra built (value accounting + off-peak metering analyzer), **data pending** | ✅ PASS (p95 376ms) |

## Queued, in order

1. **Rollout (#1) — flipped 2026-12-30, now in the watch phase:** `/calibration` now has data —
   **884 labeled decisions: 870 retro + 14 live** (see Gotchas for retro provenance). Headline:
   `falseAllowRate = 0/127` judge-allows labeled (was 0 by construction before), `falseAskRate =
   757/757` — i.e. the OLD audit-week pipeline's asks were all noise by face-value review, which
   tracks: ask volume was dominated by the three defects fixed 2026-12-30 (compound obfuscation,
   `within_request` hedges, `ask-grep-credentials` text matching). **Do not read 100% as
   balanced's future noise** — live balanced labels (real prompts + 1% sampling) start
   accumulating now and are counted separately (`labelSources`). Auto-tighten fires above 1% over
   ≥100 samples; confidence separation currently n=127 correct-mean 0.42, no false labels yet.
2. **H4 — LLM-judge rubric scorer** (decision b): scores `plan-s3` / `review-policy`
   (0–3 rubrics) so planner/reviewer comparisons become possible; until then `score: null`.
3. **mimo-v2.6-pro actual-vs-list price check (planning pending)** — see the "Open question"
   section at the top: gather real usage through the bound roles + quota/value calibration (fresh
   session, spread-out samples, optional `OLLAMA_API_KEY`) to confirm whether actual metered cost
   exceeds the $0.435/$0.0036/$0.87 list price. Decide planner on-peak (mimo-pro vs v4.1) first.
4. **Quota analytics — waiting on samples, nothing to code:**
   | line in `/suite status` | flips to real numbers when |
   |---|---|
   | `session burn` | ≥3 snapshots in the current window spanning ≥15 min (spread-out, not back-to-back) |
   | `value/quotum` | ≥2 same-session intervals ≥0.5pp — **accumulator starts on the NEXT pi session** (this session predates the `message_end` handler) |
   | `H6a off-peak metering` | intervals with contrasting on/off-peak mixes (one run inside 12:00–18:00 UTC + one overnight); current collinear data → `no-contrast` by design |
   | `plan terms` | a densely sampled reset boundary (sparse gaps now report `unverified`, not PLAN CHANGED); open question: session reset hour moved 01:00Z → 20:00Z — confirm at the next boundary |
   | quota `RISK` | projected time-to-zero < time-to-reset (the actual alarm) |
5. **Optional, cheap:** set `OLLAMA_API_KEY` → spend cross-check derives effective prices from
   actual charges (gateway itself stays counts-only); grow the judged set toward 200 for the §9.6
   ROC; **any `roles.judge` swap must first run `npm run suite -- judged --judge <new-id>`**
   (thresholds are judge-specific — proven by the H5 A/B).
6. **Deferred (do not rediscover):** `codemode` gating (v1.1, not enabled), M7+ (subagents, plan
   mode, background runner, undo), npm packaging, POSIX.

## Gotchas learned the hard way (do not re-discover)

- **Retro labels are labeled with provenance (2026-12-30):** the audit week's would-asks (743)
  and judge-allows (127) were backfilled by an assistant face-value review — every record carries
  `labelSource: "retro-assistant-2026-12-30"`; 14 pre-existing live gate answers were never
  touched. `/calibration` reports `labelSources` + a provenance caveat; criteria and the borderline
  calls are in `%TEMP%\retro-labels\review-notes.md`; pre-apply snapshot of the ledger at
  `policy-ledger.jsonl.bak-20261230-retro`. Rule-resolved allows stay unlabeled BY DESIGN (the
  design never prompts/samples them; labeling them by rule would dilute falseAllowRate).
- **pi loads extension MODULE code once per session (learned 2026-12-30):** editing
  `extensions/policy/*.ts` mid-session does NOT take effect until pi restarts, while
  `config/policy.json` IS re-read per gate call — the mixed state matched every `grep` to the new
  `readsCredentials` rule through the OLD matcher (unknown fields silently ignored). After any
  gate code change: **restart pi** (not `/reload` semantics for the value accumulator — restart
  also resets it).
- **Shadow must never resolve on its own (fixed 2026-12-30):** the audit branch used to run its
  own resolution — it consulted the judge for `noJudge` rules and let it lower a rule `ask` to
  `allow`, so the ledger logged `would allow` where `balanced` would have prompted
  (`my8y3apk-muardd`). Gate resolution is now one shared path (`resolveAsk` + `settle` in
  `extensions/policy/index.ts`) with a `humanOnly` guard in `decideVerdict`; any new resolution
  logic goes there, never in a posture branch. Shadow also deliberately does NOT simulate the
  escalation ladder (no human answers exist to break ask-streaks → ask-always would over-trigger).
- **Compound ≠ obfuscated (spec change 2026-12-30, PLAN §5.3 amended):** benign `;` / `$(…)`
  chains go to the judge like any single command — the blanket rule was 318 of the audit week's
  687 would-asks. A chain hiding destructive/credential/download-exec still forces ask. The
  `M1` exit-criterion wording predates this; the judged cases `compound-*` pin the new line.
- **Credential gating is target-based (2026-12-30):** `ask-grep-credentials` keys on the
  analyzer's `readsCredentials` fact (search roots, `find` filename globs, secret-shaped `grep`
  patterns) — matching raw pattern text gated `grep "devMode|import\.meta\.env\.DEV"` for merely
  mentioning `.env`. `SHEBANG_CRED_PATHS` also accepts `.ssh`/`.aws` as a path ENDS (a search
  rooted at `~/.ssh` has no trailing separator).
- **pi's Ollama provider hardcodes `cost: {input: 0…}`** (`@ollama/pi/src/catalog.ts`) — every
  "cost" in pi is $0. Our numbers are **VALUE** (catalog × tokens × off-peak), never cash
  (PLAN §5.9: value vs quota vs cash).
- **Local gateway is keyless** for `GET :11434/api/usage?group_by=model` and `/api/balance`, but
  usage relays **request counts only** (no `usage_usd`/tokens) → dollar derivation needs
  `OLLAMA_API_KEY` (or a daemon that relays more).
- **No public price-list API** (verified in `docs/openapi.yaml`); list prices come from scraping
  `https://ollama.com/pricing` (cached 24h in `~/.pi/agent/pi-toolkit/prices.json`); `cost 0`
  from a provider means *unknown*, never *free* (false-alarm lesson in commit `8023845`).
- **Presence source** (fixed 2026-12-28): `https://ollama.com/api/tags` answers **keyless** with
  the authoritative cloud catalog (bare ids); the local daemon's `:11434/api/tags` lists only
  *pulled aliases* (`x:cloud`, sometimes `x-cloud`). Checking only the pulled list made
  alive-and-well beam/mistral-large-4/clef read MISSING for weeks. Drift now merges cloud +
  pulled (and pi's registry in-pi) and normalizes ids on both sides (`normalizeModelKey` strips
  provider, `:cloud`, `-cloud`).
- **Ollama pins some models to version tags** (`deepseek-v4-pro:0813`, `clef-2:35b-a3b`,
  `clef:27b`, `deepseek-v4.1-flash:1017`/`:1214`): the unpinned id silently disappears from the
  catalog while everything keeps working (gateway usage lands on the pin). An unpinned role ref
  resolves through the pin as status `PINNED`; record it as `catalog.<model>.resolvedId` in
  roles.json. A moved pin = model version change under a stable id → drift fires `pin moved`,
  **re-run the judged set** (same rule as any judge swap).
- **`contextWindow` snapshots record pi's registry / daemon `model_info` value, NOT the rounded
  ollama.com label** (fixed 2026-12-28): the site says "1M" where the registry says `1048576`
  (and "976K" where minimax-m3.1-flash actually runs `1000000`), so a label-sourced snapshot fired
  `CONTEXT CHANGED` on **every `session_start`** while the suite path (no registry entries →
  comparison skipped) stayed silent — **verify drift fixes on both paths**. Judges `clef-2`/`clef`
  are 64k (`65536`); `config/models.json` once declared `32768` (understated 2×) — registry and
  snapshot must agree or drift cries wolf.
- **Suite flags:** `tasks [--id --model --repeat N]`, `judged [--judge <id>] [--judge-all]
  [--posture] [--filter --limit]`, `drift`. `--judge-all` = Q1 shadow; overrides disable
  fallbacks on purpose.
- **`edit-comment` spec is v2** (below-shebang, unique marker) with a `keepFirstLine ^#!` guard;
  **round-1 scores are spec-compliance only** (they inverted judgment — deepseek's 0 was the best
  answer). Round-2: everyone 3/3.
- **A `new Promise(async () => …)` that never calls `resolve()` = Node exit 13** (unfinished
  top-level await). The suite's runner chains an async IIFE for this reason — keep it that way.
- Tests live in `tests/run.ts` (explicit import list — register new files there); jiti loads TS
  the same way pi does.

## Machine-local state (gitignored, outside the repo)

- `~/.pi/agent/pi-toolkit/balance-history.jsonl` — quota snapshots (currently clustered within
  minutes; needs spread), `prices.json` (24h), `drift.json`, `session-state.json`
- `~/.pi/agent/models.json` — decision-model declarations (merged by `scripts/install.ps1`,
  **never overwritten**): hand-edited `contextWindow` 32768 → 65536 (2026-12-28) to match the
  daemon's `model_info`; keep in sync with `config/models.json` **by hand**
- `~/.pi/agent/policy-ledger.jsonl` — gate decisions (audit/shadow week 12-23..30, enforcing since 12-30)
- `suite/work/edit-comment` — pinned clone at `dc0a7bc` (runner resets it every rep)
- Gate config: `config/policy.json` (posture **balanced** since 2026-12-30, thresholds 0.7/0.2 confirmed optimal)

## First actions next session

1. `npm test` + `git log --oneline -8` (sanity).
2. Restart pi **fresh** (not `/reload` semantics matter: value accumulator resets per session) so
   `value/quotum` starts collecting; then `npm run suite -- drift` now and once more ≥15 min later
   → the burn line turns into a rate.
3. Check `/calibration` for accumulated audit decisions — if the week is up, review and flip to
   `balanced` (that was the whole point of the gate).
4. If working the queue: #2 = LLM-judge rubric scorer (design in PLAN §8.3, `score: null` tasks).
