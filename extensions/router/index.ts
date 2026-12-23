/**
 * pi-toolkit ROUTER (PLAN.md §5.5): a virtual model `kit/auto` that maps
 * roles (driver, scout, planner, reviewer) to physical models so model choice
 * is data (`config/roles.json`), not code. A model swap is a one-line diff.
 *
 * Routing rules:
 *   user         -> driver binding (time-aware on/off-peak); if the previous
 *                   physical model already IS that binding, keep it verbatim
 *                   (cache preservation - one switch per session at most)
 *   continuation -> stay on request.previous (the single biggest cost lever)
 *   retry        -> stay on request.failed unless the error reports context
 *                   overflow / provider overload, then escalate one tier
 *                   (scout -> driver -> planner)
 *   direct       -> scout (compaction summaries, auxiliary calls; no state)
 *
 * route() never throws for a missing model: it walks role candidates, then
 * the hardcoded default, and only then throws (a throw ends the request).
 * It never routes to another virtual model.
 */

import type { ExtensionAPI, ExtensionContext, ModelRoute, ModelRouteRequest } from "@earendil-works/pi-coding-agent";
import { recordRoute } from "../policy/ledger.ts";
import {
  DEFAULT_OFFPEAK,
  ESCALATION_TIERS,
  isOffPeak,
  idSchemes,
  loadRoles,
  roleCandidates,
  splitModel,
  type RolesFile,
} from "./roles.ts";

export interface RouterState {
  role?: string;
}

type RouterRequest = ModelRouteRequest<RouterState>;

/** Hardcoded last-resort default (never a virtual model). */
const DEFAULT_MODEL = "ollama/minimax-m3.1-flash:cloud";

interface PhysicalLike {
  provider: string;
  id: string;
}

async function findPhysical(ctx: ExtensionContext, ref: string): Promise<PhysicalLike | undefined> {
  const split = splitModel(ref);
  if (!split) return undefined;
  const { provider, id } = split;

  // Prefer models whose provider has working credentials; fall back to plain find.
  const candidates = idSchemes(id);
  try {
    const available = (await ctx.modelRegistry.getAvailableOfType("chat", provider)) as PhysicalLike[] | undefined;
    if (Array.isArray(available) && available.length > 0) {
      for (const c of candidates) {
        const m = available.find((x) => x.id === c);
        if (m) return m;
      }
      return undefined; // provider reachable but this id is gone -> caller falls back
    }
  } catch {
    /* fall through to find() */
  }
  for (const c of candidates) {
    const m = ctx.modelRegistry.find(provider, c) as PhysicalLike | undefined;
    if (m) return m;
  }
  return undefined;
}

/** First candidate that resolves, per role candidate order, then DEFAULT_MODEL. */
async function resolveModel(ctx: ExtensionContext, refs: string[]): Promise<PhysicalLike | undefined> {
  for (const ref of refs) {
    const m = await findPhysical(ctx, ref);
    if (m) return m;
  }
  if (refs.length > 0 || true) {
    const fallback = await findPhysical(ctx, DEFAULT_MODEL);
    if (fallback) return fallback;
  }
  return undefined;
}

function sameModel(a: PhysicalLike | undefined, b: PhysicalLike | undefined): boolean {
  return Boolean(a && b && a.provider === b.provider && a.id === b.id);
}

function roleOf(refs: string[], roles: RolesFile): string | undefined {
  for (const [name, binding] of Object.entries(roles.roles ?? {})) {
    const all = [binding.model, binding.onPeakModel, binding.offPeakModel, ...(binding.fallbacks ?? [])].filter(Boolean) as string[];
    if (refs.some((r) => all.includes(r))) return name;
  }
  return undefined;
}

function escalateTier(currentRole: string | undefined): string {
  const i = ESCALATION_TIERS.indexOf((currentRole ?? "driver") as (typeof ESCALATION_TIERS)[number]);
  const next = ESCALATION_TIERS[Math.min(ESCALATION_TIERS.length - 1, (i < 0 ? 1 : i) + 1)];
  return next;
}

function refsFor(roles: RolesFile, roleName: string, now: Date): string[] {
  const binding = roles.roles?.[roleName];
  if (!binding) return [];
  return roleCandidates(binding, now, roles.offPeak ?? DEFAULT_OFFPEAK);
}

function routeTo(
  request: RouterRequest,
  ctx: ExtensionContext,
  refs: string[],
  role: string,
  state: RouterState | undefined,
  offPeak: boolean,
): Promise<ModelRoute<RouterState>> {
  return (async () => {
    const model = await resolveModel(ctx, refs);
    if (!model) throw new Error(`kit/auto: no routable model for role '${role}' (tried ${refs.join(", ") || "none"}, default ${DEFAULT_MODEL})`);
    const roles = loadRoles();
    const thinking = (roles.roles?.[role]?.thinking ?? "medium") as string;
    const stateOut = state && state.role === role ? undefined : state;
    recordRoute(undefined, {
      schema: 2,
      kind: "route",
      ts: new Date().toISOString(),
      reason: request.reason,
      role,
      model: `${model.provider}/${model.id}`,
      thinkingLevel: thinking,
      offPeak,
      utcHour: new Date().getUTCHours(),
    });
    return { model: model as never, thinkingLevel: (request.thinkingLevel ?? thinking) as never, state: stateOut };
  })();
}

export default function (pi: ExtensionAPI) {
  pi.registerVirtualModel<RouterState>({
    provider: "kit",
    id: "auto",
    name: "Auto",
    thinkingLevels: ["off", "low", "medium", "high"],
    // contextWindow/maxTokens intentionally unset: unset limits mean "unknown",
    // so context usage and compaction use the routed physical model's limits.

    async route(request, ctx): Promise<ModelRoute<RouterState>> {
      const roles = loadRoles();
      const now = new Date();
      const offPeak = isOffPeak(now, roles.offPeak ?? DEFAULT_OFFPEAK);

      // direct: compaction summaries / auxiliary calls -> scout (no state).
      if (request.reason === "direct") {
        const refs = refsFor(roles, "scout", now);
        const model = await resolveModel(ctx, refs);
        if (!model) throw new Error("kit/auto: no routable model for scout/direct");
        recordRoute(undefined, {
          schema: 2,
          kind: "route",
          ts: now.toISOString(),
          reason: "direct",
          role: "scout",
          model: `${model.provider}/${model.id}`,
          offPeak,
          utcHour: now.getUTCHours(),
        });
        return { model: model as never, thinkingLevel: (request.thinkingLevel ?? "off") as never };
      }

      // retry: stay on the failed model unless overflow/overload says escalate.
      if (request.reason === "retry" && request.failed) {
        const err = `${request.failed.message?.errorMessage ?? ""} ${request.failed.message?.stopReason ?? ""}`.toLowerCase();
        const recoverable =
          /context|too long|too large|maximum.*token|token limit|overflow/.test(err) ||
          /overload|rate.?limit|429|503|capacity|unavailable|timeout/.test(err);
        if (!recoverable) {
          const failed = request.failed.model as PhysicalLike;
          recordRoute(undefined, {
            schema: 2,
            kind: "route",
            ts: now.toISOString(),
            reason: "retry:stay",
            role: request.state?.role,
            model: `${failed.provider}/${failed.id}`,
            thinkingLevel: request.failed.thinkingLevel,
            offPeak,
            utcHour: now.getUTCHours(),
          });
          return {
            model: failed as never,
            thinkingLevel: (request.failed.thinkingLevel ?? request.thinkingLevel ?? "medium") as never,
            state: request.state?.role ? undefined : request.state,
          };
        }
        const nextRole = escalateTier(request.state?.role);
        return routeTo(request, ctx, refsFor(roles, nextRole, now), nextRole, { role: nextRole }, offPeak);
      }

      // continuation: stay on the previous physical model (keeps the prompt cache).
      if (request.reason === "continuation" && request.previous) {
        const prev = request.previous.model as PhysicalLike;
        recordRoute(undefined, {
          schema: 2,
          kind: "route",
          ts: now.toISOString(),
          reason: "continuation",
          role: request.state?.role,
          model: `${prev.provider}/${prev.id}`,
          thinkingLevel: request.previous.thinkingLevel,
          offPeak,
          utcHour: now.getUTCHours(),
        });
        return {
          model: prev as never,
          thinkingLevel: (request.previous.thinkingLevel ?? request.thinkingLevel ?? "medium") as never,
          state: undefined, // keep current state untouched
        };
      }

      // user: resolve the driver binding (time-aware).
      const refs = refsFor(roles, "driver", now);
      const resolved = await resolveModel(ctx, refs);

      // Cache preservation: if the previous model already is the resolved
      // binding, return it verbatim (same model + thinking level).
      const prev = request.previous?.model as PhysicalLike | undefined;
      if (prev && resolved && sameModel(prev, resolved)) {
        recordRoute(undefined, {
          schema: 2,
          kind: "route",
          ts: now.toISOString(),
          reason: "user:sticky",
          role: "driver",
          model: `${prev.provider}/${prev.id}`,
          thinkingLevel: request.previous?.thinkingLevel,
          offPeak,
          utcHour: now.getUTCHours(),
        });
        return {
          model: prev as never,
          thinkingLevel: (request.previous?.thinkingLevel ?? request.thinkingLevel ?? roles.roles?.driver?.thinking ?? "medium") as never,
          state: request.state?.role === "driver" ? undefined : { role: "driver" },
        };
      }

      if (!resolved) throw new Error(`kit/auto: no routable driver model (tried ${refs.join(", ") || "none"}, default ${DEFAULT_MODEL})`);

      const role = roleOf(refs, roles) ?? "driver";
      recordRoute(undefined, {
        schema: 2,
        kind: "route",
        ts: now.toISOString(),
        reason: request.reason,
        role,
        model: `${resolved.provider}/${resolved.id}`,
        thinkingLevel: roles.roles?.[role]?.thinking,
        offPeak,
        utcHour: now.getUTCHours(),
      });
      return {
        model: resolved as never,
        thinkingLevel: (request.thinkingLevel ?? roles.roles?.[role]?.thinking ?? "medium") as never,
        state: { role },
      };
    },
  });
}
