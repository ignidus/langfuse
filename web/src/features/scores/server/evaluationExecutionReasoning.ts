import {
  getTraceByIdFromEventsTable,
  getTraceByIdFromTracesTable,
  logger,
} from "@langfuse/shared/src/server";

const hasReasoning = (value: unknown): value is string =>
  typeof value === "string" &&
  value.trim().length > 0 &&
  value.trim() !== "placeholder";

type ReasoningStatus =
  | "available"
  | "missing_link"
  | "missing_execution"
  | "missing_output"
  | "identity_mismatch"
  | "test_execution"
  | "unsupported_output"
  | "read_error";

export async function getEvaluationExecutionReasoning(score: {
  projectId: string;
  traceId: string | null;
  observationId: string | null;
  executionTraceId: string | null;
  comment: string | null;
}): Promise<{ reasoning: string | null; reasoningStatus: ReasoningStatus }> {
  if (hasReasoning(score.comment))
    return { reasoning: score.comment, reasoningStatus: "available" };
  if (!score.executionTraceId || !score.traceId)
    return { reasoning: null, reasoningStatus: "missing_link" };

  try {
    const params = {
      projectId: score.projectId,
      traceId: score.executionTraceId,
      renderingProps: { truncated: false, shouldJsonParse: true },
    };
    let eventsReadFailed = false;
    const eventsExecution = await getTraceByIdFromEventsTable(params).catch(
      (error: unknown) => {
        eventsReadFailed = true;
        logger.warn("Failed to read evaluator execution events", { error });
        return null;
      },
    );
    const execution =
      eventsExecution ?? (await getTraceByIdFromTracesTable(params));

    if (!execution)
      return {
        reasoning: null,
        reasoningStatus: eventsReadFailed ? "read_error" : "missing_execution",
      };

    if (
      execution.projectId !== score.projectId ||
      execution.id !== score.executionTraceId
    )
      return { reasoning: null, reasoningStatus: "identity_mismatch" };

    const metadata = execution.metadata;
    if (
      metadata?.target_trace_id !== score.traceId ||
      (metadata?.target_observation_id ?? null) !== score.observationId
    )
      return { reasoning: null, reasoningStatus: "identity_mismatch" };

    if (
      metadata?.evaluator_test === "true" ||
      metadata?.evaluator_test === true
    )
      return { reasoning: null, reasoningStatus: "test_execution" };

    if (execution.output == null || execution.output === "")
      return { reasoning: null, reasoningStatus: "missing_output" };
    let output: unknown = execution.output;
    if (typeof output === "string") {
      try {
        output = JSON.parse(output);
      } catch {
        return { reasoning: null, reasoningStatus: "unsupported_output" };
      }
    }
    if (output == null)
      return { reasoning: null, reasoningStatus: "missing_output" };
    if (!output || typeof output !== "object" || Array.isArray(output))
      return { reasoning: null, reasoningStatus: "unsupported_output" };

    const result = output as Record<string, unknown>;
    const reasoning = hasReasoning(result.reasoning)
      ? result.reasoning
      : hasReasoning(result.scoreExplanation)
        ? result.scoreExplanation
        : null;
    if (reasoning) return { reasoning, reasoningStatus: "available" };
    const values = [result.reasoning, result.scoreExplanation];
    return {
      reasoning: null,
      reasoningStatus:
        ("reasoning" in result || "scoreExplanation" in result) &&
        values.every((value) => value == null || typeof value === "string")
          ? "missing_output"
          : "unsupported_output",
    };
  } catch (error) {
    logger.warn("Failed to read linked evaluator reasoning", {
      projectId: score.projectId,
      executionTraceId: score.executionTraceId,
      error,
    });
    return { reasoning: null, reasoningStatus: "read_error" };
  }
}
