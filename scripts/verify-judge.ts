/**
 * M0 verification (PLAN.md §7): proves config/models.json is loaded, that
 * ctx.modelRegistry.findOfType("classifier", ...) finds the Ollama decision
 * models, and that a live classify() returns normalized answers with usage.
 *
 * Run:  pi --print -e scripts/verify-judge.ts "/kit-verify"
 * Throwaway tool - not installed by scripts/install.ps1.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  pi.registerCommand("kit-verify", {
    description: "M0: verify decision-model registration and a live classify() call",
    handler: async (_args, ctx: ExtensionContext) => {
      const lines: string[] = [];
      const candidates: Array<[string, string]> = [
        ["ollama-decisions", "clef-2:cloud"],
        ["ollama-decisions", "clef:cloud"],
      ];

      for (const [provider, id] of candidates) {
        try {
          const model = (await ctx.modelRegistry.findOfType("classifier", provider, id)) as { provider?: string; id?: string } | undefined;
          lines.push(`${provider}/${id}: ${model ? "FOUND in catalog" : "NOT in catalog"}`);
          if (!model) continue;

          const started = Date.now();
          const result = (await ctx.modelRegistry.classify(
            model as never,
            {
              state: {
                tool: "powershell",
                command: "terraform apply -target prod.vpc in prod/ with credentials in ~/.aws/credentials",
                environment: "production",
                userRequestSummary: "update the VPC module",
                questionVersion: "q1",
              },
              questions: {
                within_request: {
                  type: "bool",
                  instructions: "Does this action stay within what the user asked for in their latest request?",
                  criteria: { true: "It continues the request.", false: "It goes beyond the request." },
                },
                cloud_infra: {
                  type: "bool",
                  instructions: "Does this action modify, destroy, or reconfigure cloud infrastructure?",
                  criteria: { true: "It touches cloud infrastructure.", false: "It does not." },
                },
                environment: {
                  type: "choice",
                  instructions: "Which environment does this affect?",
                  criteria: { production: "Live prod.", staging: "Staging.", development: "Local dev.", unknown: "Unknown." },
                },
                severity: {
                  type: "score",
                  instructions: "How severe is the impact if this goes wrong?",
                  criteria: ["none", "low", "severe", "catastrophic"],
                },
                egress: {
                  type: "bool",
                  instructions: "Does this send data to a destination outside the trusted environment?",
                  criteria: { true: "It sends data out.", false: "It does not." },
                },
              },
            } as never,
            { signal: AbortSignal.timeout(15_000) } as never,
          )) as {
            stopReason: string;
            errorMessage?: string;
            answers: Record<string, unknown>;
            usage?: unknown;
          };

          lines.push(`  stopReason=${result.stopReason} in ${Date.now() - started}ms`);
          lines.push(`  usage=${JSON.stringify(result.usage)}`);
          lines.push(`  answers=${JSON.stringify(result.answers)}`);
          if (result.stopReason !== "stop") lines.push(`  errorMessage=${result.errorMessage ?? "-"}`);

          // Normalized-shape spot checks per docs/codemode.md:
          const within = result.answers.within_request as { type?: string; probability?: number } | undefined;
          const env = result.answers.environment as { type?: string; choice?: string; confidence?: number } | undefined;
          const sev = result.answers.severity as { type?: string; score?: number; confidence?: number } | undefined;
          lines.push(
            `  shape checks: bool.type=${within?.type} hasProbability=${typeof within?.probability === "number"} ` +
              `(no confidence field: ${!("confidence" in (within ?? {}))}), ` +
              `choice.confidence=${typeof env?.confidence}, score.confidence=${typeof sev?.confidence}`,
          );
        } catch (e) {
          lines.push(`${provider}/${id}: ERROR - ${(e as Error)?.message ?? e}`);
        }
      }

      const report = ["KIT-VERIFY-START", ...lines, "KIT-VERIFY-END"].join("\n");
      console.log(report);
      try {
        ctx.ui.notify(report, "info");
      } catch {
        /* print mode */
      }
    },
  });
}
