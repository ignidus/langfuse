import {
  getTraceByIdFromEventsTable,
  getTraceByIdFromTracesTable,
  logger,
} from "@langfuse/shared/src/server";

const hasReasoning = (value: unknown): value is string =>
  typeof value === "string" &&
  value.trim().length > 0 &&
  value.trim() !== "placeholder";

export async function getEvaluationExecutionReasoning(score: {
  projectId: string;
  traceId: string | null;
  observationId: string | null;
  executionTraceId: string | null;
  comment: string | null;
}): Promise<string | null> {
  if (hasReasoning(score.comment)) return score.comment;
  if (!score.executionTraceId || !score.traceId) return null;

  try {
    const params = {
      projectId: score.projectId,
      traceId: score.executionTraceId,
      renderingProps: { truncated: false, shouldJsonParse: true },
    };
    const execution =
      (await getTraceByIdFromEventsTable(params)) ??
      (await getTraceByIdFromTracesTable(params));

    if (
      !execution ||
      execution.projectId !== score.projectId ||
      execution.id !== score.executionTraceId
    )
      return null;

    const metadata = execution.metadata;
    if (
      metadata?.target_trace_id !== score.traceId ||
      (metadata?.target_observation_id ?? null) !== score.observationId ||
      metadata?.evaluator_test === "true" ||
      metadata?.evaluator_test === true
    )
      return null;

    const output: unknown =
      typeof execution.output === "string"
        ? JSON.parse(execution.output)
        : execution.output;
    if (!output || typeof output !== "object" || Array.isArray(output))
      return null;

    const result = output as Record<string, unknown>;
    if (hasReasoning(result.reasoning)) return result.reasoning;
    return hasReasoning(result.scoreExplanation)
      ? result.scoreExplanation
      : null;
  } catch (error) {
    logger.warn("Failed to read linked evaluator reasoning", {
      projectId: score.projectId,
      executionTraceId: score.executionTraceId,
      error,
    });
    return null;
  }
}
