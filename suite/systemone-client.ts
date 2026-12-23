/**
 * System One HTTP client - SUITE HARNESS ONLY.
 *
 * The gate itself never speaks this protocol: it calls
 * ctx.modelRegistry.classify() inside pi (PLAN.md §1.2: "no custom protocol
 * code, no adapter, no HTTP client of our own"). The offline judged set runs
 * OUTSIDE pi (fast enough to drive the whole set per model, §8.4), so the
 * harness needs its own tiny client against the local Ollama daemon, which
 * serves /v1/systemone without an API key.
 *
 * Wire format verified live (Appendix A): bool questions are sent as "noul"
 * and come back as { type: "noul", noul: <probability> }; pi normalizes that
 * to { type: "bool", probability } - we do the same here.
 */

export type WireAnswer =
  | { type: "bool"; probability: number }
  | { type: "choice"; choice: string; probabilities?: Record<string, number>; confidence: number }
  | { type: "score"; score: number; confidence: number };

export interface WireQuestion {
  type: "bool" | "choice" | "score";
  instructions: string;
  criteria: Record<string, string> | string[] | { true: string; false: string };
}

export interface ClassifyHttpResult {
  stopReason: "stop" | "error" | "aborted";
  errorMessage?: string;
  answers: Record<string, WireAnswer>;
  usage?: { input?: number; output?: number };
}

export interface ClassifyHttpOptions {
  host?: string;
  model: string;
  state: Record<string, unknown>;
  questions: Record<string, WireQuestion>;
  signal?: AbortSignal;
}

const DEFAULT_HOST = "http://127.0.0.1:11434";

/** POST {host}/v1/systemone with bool -> noul conversion; never throws. */
export async function classifyHttp(opts: ClassifyHttpOptions): Promise<ClassifyHttpResult> {
  const host = (opts.host ?? DEFAULT_HOST).replace(/\/+$/, "");
  const wireQuestions: Record<string, unknown> = {};
  for (const [id, q] of Object.entries(opts.questions)) {
    wireQuestions[id] = q.type === "bool" ? { ...q, type: "noul" } : q;
  }

  try {
    const res = await fetch(`${host}/v1/systemone`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: opts.model, state: opts.state, questions: wireQuestions }),
      signal: opts.signal,
    });
    if (!res.ok) {
      return { stopReason: "error", answers: {}, errorMessage: `HTTP ${res.status} ${res.statusText}` };
    }
    const payload = (await res.json()) as {
      answers?: Record<string, { type?: string; noul?: number; choice?: string; confidence?: number; score?: number; probabilities?: Record<string, number> }>;
      usage?: { input_tokens?: number; output_tokens?: number };
    };

    const answers: Record<string, WireAnswer> = {};
    for (const [id, a] of Object.entries(payload.answers ?? {})) {
      if (!a) continue;
      if (a.type === "noul" && typeof a.noul === "number") {
        answers[id] = { type: "bool", probability: a.noul };
      } else if (a.type === "choice" && typeof a.choice === "string") {
        answers[id] = { type: "choice", choice: a.choice, probabilities: a.probabilities, confidence: a.confidence ?? 0 };
      } else if (a.type === "score" && typeof a.score === "number") {
        answers[id] = { type: "score", score: a.score, confidence: a.confidence ?? 0 };
      } else if (a.type === "bool" && typeof (a as { probability?: number }).probability === "number") {
        answers[id] = { type: "bool", probability: (a as { probability: number }).probability };
      }
    }
    if (Object.keys(answers).length === 0) {
      return { stopReason: "error", answers: {}, errorMessage: "no parseable answers in response" };
    }
    return {
      stopReason: "stop",
      answers,
      usage: { input: payload.usage?.input_tokens, output: payload.usage?.output_tokens },
    };
  } catch (e) {
    const err = e as Error;
    const aborted = err?.name === "AbortError" || opts.signal?.aborted;
    return {
      stopReason: aborted ? "aborted" : "error",
      answers: {},
      errorMessage: aborted ? "aborted/timeout" : err?.message ?? String(e),
    };
  }
}
