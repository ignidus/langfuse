import { useRouter } from "next/router";
import Page from "@/src/components/layouts/page";
import { api } from "@/src/utils/api";
import { FieldReviewTable } from "@/src/components/table/use-cases/field-review";
import { AiSummaryReview } from "@/src/components/table/use-cases/ai-summary-review";
import { Clock, Coins } from "lucide-react";
import { usdFormatter } from "@/src/utils/numbers";

export default function FieldReviewPage() {
  const router = useRouter();
  const projectId = router.query.projectId as string;
  const traceId = router.query.traceId as string;
  const decisionQuality = api.scores.decisionQualityReview.useQuery(
    { projectId, traceId },
    { enabled: !!projectId && !!traceId },
  );

  if (!traceId) {
    return (
      <Page
        scrollable
        headerProps={{
          title: "Field Review",
          help: {
            description:
              "Review field-level evaluations and AI summary quality for a submission.",
            href: "https://langfuse.com/docs",
          },
        }}
      >
        <div className="flex h-full items-center justify-center rounded-lg border border-dashed">
          <p className="text-muted-foreground text-sm">
            Please select a trace to review field-level results.
          </p>
        </div>
      </Page>
    );
  }

  return (
    <Page
      scrollable
      headerProps={{
        title: "Field Review",
        help: {
          description:
            "Review field-level evaluations and AI summary quality for a submission.",
          href: "https://langfuse.com/docs",
        },
      }}
    >
      <div className="space-y-6">
        <section aria-labelledby="ai-summary-review-heading">
          <h2
            id="ai-summary-review-heading"
            className="mb-3 text-lg font-semibold"
          >
            AI Summary Review
          </h2>
          <AiSummaryReview projectId={projectId} traceId={traceId} />
        </section>

        <section aria-labelledby="decision-quality-heading">
          <h2
            id="decision-quality-heading"
            className="mb-3 text-lg font-semibold"
          >
            Decision Quality
          </h2>
          <div className="bg-card space-y-4 rounded-lg border p-6">
            {decisionQuality.isLoading ? (
              <p className="text-muted-foreground text-sm">
                Loading decision quality…
              </p>
            ) : decisionQuality.isError ? (
              <p className="text-destructive text-sm">
                Could not load the decision quality score.
              </p>
            ) : decisionQuality.data ? (
              <>
                <p className="text-sm font-bold">
                  {decisionQuality.data.verdict?.replace(/_/g, " ") ??
                    "Verdict unavailable"}
                </p>
                <p className="text-muted-foreground text-xs">
                  Evaluated{" "}
                  {new Date(decisionQuality.data.timestamp).toLocaleString()}
                </p>
                {(decisionQuality.data.durationMs != null ||
                  decisionQuality.data.estimatedCostUsd != null) && (
                  <div className="flex flex-wrap gap-4">
                    {decisionQuality.data.durationMs != null && (
                      <div className="text-muted-foreground flex items-center gap-2 text-sm">
                        <Clock className="h-4 w-4" aria-hidden="true" />
                        <span className="font-mono">
                          {(decisionQuality.data.durationMs / 1000).toFixed(2)}s
                        </span>
                      </div>
                    )}
                    {decisionQuality.data.estimatedCostUsd != null && (
                      <div className="text-muted-foreground flex items-center gap-2 text-sm">
                        <Coins className="h-4 w-4" aria-hidden="true" />
                        <span className="font-mono">
                          {usdFormatter(decisionQuality.data.estimatedCostUsd)}
                        </span>
                      </div>
                    )}
                  </div>
                )}
                <p className="text-sm leading-7 break-words whitespace-pre-wrap">
                  {decisionQuality.data.reasoning?.trim() &&
                  decisionQuality.data.reasoning.trim() !== "placeholder"
                    ? decisionQuality.data.reasoning
                    : decisionQuality.data.reasoningStatus === "identity_mismatch"
                      ? "Reasoning unavailable: execution does not match this evaluation."
                      : decisionQuality.data.reasoningStatus === "test_execution"
                        ? "Reasoning unavailable: linked execution is a test."
                        : decisionQuality.data.reasoningStatus === "unsupported_output"
                          ? "Reasoning unavailable: execution output format is unsupported."
                          : decisionQuality.data.reasoningStatus === "read_error"
                            ? "Reasoning unavailable: execution could not be read."
                            : decisionQuality.data.reasoningStatus === "missing_execution"
                              ? "Reasoning unavailable: linked execution was not found."
                              : decisionQuality.data.reasoningStatus === "missing_link"
                                ? "Reasoning unavailable: no linked execution."
                                : "Reasoning was not saved for this evaluation"}
                </p>
              </>
            ) : (
              <p className="text-muted-foreground text-sm">Not evaluated</p>
            )}
          </div>
        </section>

        <section aria-labelledby="field-review-heading">
          <h2 id="field-review-heading" className="mb-3 text-lg font-semibold">
            Field-Level Review
          </h2>
          <FieldReviewTable projectId={projectId} traceId={traceId} />
        </section>
      </div>
    </Page>
  );
}
