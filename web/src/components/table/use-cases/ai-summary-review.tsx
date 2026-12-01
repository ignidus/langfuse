import { api } from "@/src/utils/api";
import { Clock, Coins } from "lucide-react";
import { usdFormatter } from "@/src/utils/numbers";

export function AiSummaryReview({
  projectId,
  traceId,
}: {
  projectId: string;
  traceId: string;
}) {
  const summaryReview = api.scores.aiSummaryReview.useQuery(
    {
      projectId,
      traceId,
    },
    {
      enabled: Boolean(projectId && traceId),
    },
  );

  if (summaryReview.isLoading) {
    return (
      <div className="text-muted-foreground rounded-lg border p-6 text-sm">
        Loading AI summary review…
      </div>
    );
  }

  if (summaryReview.error) {
    return (
      <div className="border-destructive text-destructive rounded-lg border p-6 text-sm">
        Unable to load AI summary review: {summaryReview.error.message}
      </div>
    );
  }

  if (!summaryReview.data) {
    return (
      <div className="text-muted-foreground rounded-lg border border-dashed p-6 text-sm">
        No AI Summary Quality evaluator score is available for this submission
        yet.
      </div>
    );
  }

  const reasoning = summaryReview.data.reasoning?.trim()
    ? summaryReview.data.reasoning
    : "Reasoning was not recorded for this evaluation.";

  return (
    <div className="bg-card rounded-lg border p-6">
      <p className="text-muted-foreground text-sm">AI Summary Quality</p>
      <div className="mt-2 flex items-baseline gap-2">
        <span className="text-4xl font-bold">
          {summaryReview.data.score ?? "—"}
        </span>
        <span className="text-muted-foreground text-lg">/ 5</span>
      </div>
      <p className="text-muted-foreground mt-2 text-xs">
        Evaluated {new Date(summaryReview.data.timestamp).toLocaleString()}
      </p>

      {(summaryReview.data.durationMs != null ||
        summaryReview.data.estimatedCostUsd != null) && (
        <div className="mt-4 flex flex-wrap gap-4 border-t pt-4">
          {summaryReview.data.durationMs != null && (
            <div className="flex items-center gap-2">
              <Clock className="text-muted-foreground h-4 w-4" />
              <span className="text-muted-foreground font-mono text-sm">
                {`${(summaryReview.data.durationMs / 1000).toFixed(2)}s`}
              </span>
            </div>
          )}
          {summaryReview.data.estimatedCostUsd != null && (
            <div className="flex items-center gap-2">
              <Coins className="text-muted-foreground h-4 w-4" />
              <span className="text-muted-foreground font-mono text-sm">
                {usdFormatter(summaryReview.data.estimatedCostUsd)}
              </span>
            </div>
          )}
        </div>
      )}

      <div className="mt-4 border-t pt-4">
        <p className="text-sm leading-7 break-words whitespace-pre-wrap">
          {reasoning}
        </p>
      </div>
    </div>
  );
}
