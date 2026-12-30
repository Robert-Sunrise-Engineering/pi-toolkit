# pi-toolkit

A personal agentic toolset for [pi](https://github.com/badlogic/pi-coding-agent): turning pi into a
world-class development, research, and agentic harness on Ollama Cloud.

## Current state

**Implemented — PLAN.md milestones M0–M6 are built, tested (183 unit tests) and installed** via
`scripts/install.ps1` (junctions into `~/.pi/agent/extensions/`, decision models merged into
`~/.pi/agent/models.json`). The gate currently runs in **`balanced` posture** (since 2026-12-30; before that a shadow `audit`
week where every verdict was written to the ledger but nothing blocked or prompted).
See [`PLAN.md`](./PLAN.md) for architecture, specs, and the milestone list — and
**[`NEXT.md`](./NEXT.md) for the session handoff: current state, queue, and gotchas.**

What exists today:

- **Goal:** replace Claude Code's auto mode, whose classifier is Anthropic-hosted and goes away
  in February 2027.
- **Key finding:** Ollama Cloud hosts Cloudflare's `clef` / `clef-2` native decision models at
  `POST {host}/v1/systemone`, which is **protocol-identical** to pi's built-in `typesafe-system-one`
  transport. The auto-mode replacement is a `models.json` entry, not a research project.
  Cost: **$0.24 / 1M input tokens**, ~$0.00008 per safety check.
- **Differentiator:** pi's decision models return a **confidence** value. Claude Code's classifier
  does not. That enables fail-closed escalation, which is why this can be *stricter* than what
  Claude Code was doing, not merely equivalent.
- **Policy gate** (`extensions/policy/`) — rules → decision model → human, on pi's `tool_call` /
  `user_bash` events; deny > ask > allow precedence, obfuscation and risky-compound detection,
  credential-path gating, short-TTL verdict cache, audit sampling, redacted ledger. Enforcing
  (`balanced`) since 2026-12-30, after a shadow (`audit`) week + offline judged-set review.
- **Trust map** (`config/environments.json`) — project → environment ground truth (never
  `trust.json`, which pi reserves). Unknown paths are treated as production.
- **Judge** — `clef-2:cloud` on the local Ollama daemon, fallback `clef:cloud`, then ask the human;
  model binding lives in `config/roles.json` (`roles.judge`), never hardcoded.
- **Router** (`extensions/router/`) — virtual model `kit/auto`, role bindings in `config/roles.json`,
  on/off-peak model bindings, cache-preserving continuation/retry routing.
- **Feedback** (`extensions/feedback/`) — `/calibration` (selection-bias aware), `/suite status`
  drift report **plus quota burn/projection**, session auto-tightening with permanent changes
  proposed as a diff, rule proposals (never written to `policy.json` without approval). The **price-changed alarm** compares the
  `roles.json` snapshot against the published `https://ollama.com/pricing` table (cached 24h),
  because pi's registry reports cost 0 for every Ollama model and can never see a change. The
  **spend cross-check** reads the **local gateway with no API key** (`GET 127.0.0.1:11434/api/usage`
  and `/api/balance`, which forward the daemon's signed-in session) for **activity by model** and
  **allowance remaining**; setting `OLLAMA_API_KEY` adds dollar-level derivation from actual
  charges (`ollama.com/api/usage`, on-peak-hour path for 24h, band test for 30d) and reports
  `SPEND DRIFT` only when that interval is disjoint from the list band - so an unknown
  on/off-peak mix can never manufacture a false alarm.
- **Suite** (`suite/`) — offline judged set, benchmark tasks through the real pi harness, drift
  check; results in `suite/results/` (version-controlled), with USD **value** computed from the
  `roles.json` catalog snapshot × the off-peak multiplier (pi reports $0 for Ollama models).
  Deterministic tasks are scored automatically (`scoring` spec: answer matching + pinned-copy git
  state; pinned copies are reset to their pin before every run); subjective rubrics stay
  `score: null` for review.

## Usage

```powershell
npm test                    # unit tests
npm run suite -- judged     # offline judged set: false-allow / false-ask / threshold ROC
npm run suite -- tasks      # benchmark tasks through the real pi harness
npm run suite -- drift      # role bindings vs the local daemon catalog
scripts\install.ps1         # (re)link extensions + merge models.json into ~/.pi/agent
```

Optional: the drift report always includes **keyless** spend context from the local Ollama
gateway (`/api/usage` request counts per model + `/api/balance` allowance percentages). Set
`OLLAMA_API_KEY` (create one at `ollama.com/settings/keys`) to add dollar-level price derivation
from your actual charges - the daemon relays counts only, so derivation needs the API.

Inside pi: `/policy status`, `/policy why <cmd>`, `/policy posture audit|balanced|strict|open`,
`/policy propose`, `/policy review`, `/calibration`, `/suite status`.

**Rollout (completed 2026-12-30):** the gate ran in `audit` posture for a week, the numbers were
reviewed (no labels by design → judged set as the false-allow evidence), then flipped to
`balanced` **durable in `config/policy.json`** (note: `/policy posture X` is session-only).
Suite `tasks` pin `PI_TOOLKIT_POSTURE=audit` so benchmarks measure models, not gate friction.

- **Three currencies, never conflated (PLAN.md §5.9):** *value* = list-price equivalent
  (`valueUsd`, what your allowance plan is metered in) · *quota* = allowance burn rate and
  reset projection, tracked keylessly in `balance-history.jsonl` with a `RISK` warning when quota
  would run out before its reset · *cash* = `purchased.balance_usd` ($0 today). Three keyless
  analyzers ride the same history: value-per-% calibration (turns the gate budget into "% of a
  quota"), off-peak metering (H6a: does your plan actually discount off-peak?), and plan-terms
  drift (a moved reset hour = the real price change). All report "pending" honestly until the
  history is dense enough.

## Layout

```
extensions/   policy gate, router, feedback loop  (junction-linked into ~/.pi/agent/extensions)
config/       policy.json, environments.json, roles.json, models.json  (version-controlled)
suite/        benchmark harness: judged set, task runner, drift; results in suite/results/
tests/        unit tests (node:test via jiti)
scripts/      install.ps1, run-ts.mjs, verify-judge.ts
```

## Target platform

Windows / PowerShell first. Models on Ollama Cloud.
