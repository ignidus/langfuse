import {
  getObservationsForTrace,
  getObservationsForTraceFromEventsTable,
  logger,
} from "@langfuse/shared/src/server";

export async function getEvaluationExecutionMetrics({
  projectId,
  executionTraceId,
}: {
  projectId: string;
  executionTraceId: string | null;
}): Promise<{ durationMs: number | null; estimatedCostUsd: number | null }> {
  const unavailable = { durationMs: null, estimatedCostUsd: null };
  if (!executionTraceId) return unavailable;

  try {
    const params = { projectId, traceId: executionTraceId };
    const events = await getObservationsForTraceFromEventsTable(params).catch(
      (error: unknown) => {
        logger.warn("Failed to read evaluator execution events", {
          projectId,
          executionTraceId,
          error,
        });
        return null;
      },
    );
    if (events && events.totalCount > events.observations.length)
      return unavailable;

    const observations = events?.observations.length
      ? events.observations
      : await getObservationsForTrace({ ...params, includeIO: false });
    if (
      observations.length === 0 ||
      observations.some(
        (observation) =>
          observation.projectId !== projectId ||
          observation.traceId !== executionTraceId,
      )
    )
      return unavailable;

    let startMs = Infinity;
    let endMs = -Infinity;
    let hasTiming = true;
    let estimatedCostUsd: number | null = null;
    for (const observation of observations) {
      const start = observation.startTime?.getTime();
      const end = observation.endTime?.getTime();
      if (
        start == null ||
        end == null ||
        !Number.isFinite(start) ||
        !Number.isFinite(end) ||
        end < start
      ) {
        hasTiming = false;
      } else {
        startMs = Math.min(startMs, start);
        endMs = Math.max(endMs, end);
      }
      if (
        observation.totalCost != null &&
        Number.isFinite(observation.totalCost)
      ) {
        estimatedCostUsd = (estimatedCostUsd ?? 0) + observation.totalCost;
      }
    }

    return {
      durationMs: hasTiming ? endMs - startMs : null,
      estimatedCostUsd,
    };
  } catch (error) {
    logger.warn("Failed to fetch evaluator execution metrics", {
      projectId,
      executionTraceId,
      error,
    });
    return unavailable;
  }
}
