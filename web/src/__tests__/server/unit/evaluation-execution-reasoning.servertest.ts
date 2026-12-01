import { beforeEach, describe, expect, it, vi } from "vitest";
import { getEvaluationExecutionReasoning } from "@/src/features/scores/server/evaluationExecutionReasoning";

const { eventsTrace, legacyTrace, warn } = vi.hoisted(() => ({
  eventsTrace: vi.fn(),
  legacyTrace: vi.fn(),
  warn: vi.fn(),
}));

vi.mock("@langfuse/shared/src/server", () => ({
  getTraceByIdFromEventsTable: eventsTrace,
  getTraceByIdFromTracesTable: legacyTrace,
  logger: { warn },
}));

const score = {
  projectId: "project-1",
  traceId: "submission-1",
  observationId: "evidence-1",
  executionTraceId: "execution-1",
  comment: "placeholder",
};
const fullReasoning = "First paragraph.\n\nComplete second paragraph.";
const execution = {
  projectId: score.projectId,
  id: score.executionTraceId,
  metadata: {
    target_trace_id: score.traceId,
    target_observation_id: score.observationId,
  },
  output: { reasoning: fullReasoning },
};

beforeEach(() => vi.resetAllMocks());

describe("Decision Quality linked execution reasoning", () => {
  it("returns the original real comment without reading any execution", async () => {
    expect(
      await getEvaluationExecutionReasoning({
        ...score,
        comment: fullReasoning,
      }),
    ).toBe(fullReasoning);
    expect(eventsTrace).not.toHaveBeenCalled();
    expect(legacyTrace).not.toHaveBeenCalled();
  });

  it.each([null, "", "  ", "placeholder"])(
    "recovers missing comment %j from the exact linked execution",
    async (comment) => {
      eventsTrace.mockResolvedValue(execution);
      expect(await getEvaluationExecutionReasoning({ ...score, comment })).toBe(
        fullReasoning,
      );
      expect(eventsTrace).toHaveBeenCalledWith({
        projectId: score.projectId,
        traceId: score.executionTraceId,
        renderingProps: { truncated: false, shouldJsonParse: true },
      });
      expect(legacyTrace).not.toHaveBeenCalled();
    },
  );

  it("recovers the model-facing scoreExplanation field saved by the normal writer", async () => {
    eventsTrace.mockResolvedValue({
      ...execution,
      output: { score: "incorrect", scoreExplanation: fullReasoning },
    });
    expect(await getEvaluationExecutionReasoning(score)).toBe(fullReasoning);
  });

  it("reads JSON output from the same legacy execution when no events execution exists", async () => {
    eventsTrace.mockResolvedValue(undefined);
    legacyTrace.mockResolvedValue({
      ...execution,
      output: JSON.stringify(execution.output),
    });
    expect(await getEvaluationExecutionReasoning(score)).toBe(fullReasoning);
    expect(legacyTrace).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: score.projectId,
        traceId: score.executionTraceId,
      }),
    );
  });

  it("does not search other traces when the score has no execution link", async () => {
    expect(
      await getEvaluationExecutionReasoning({
        ...score,
        executionTraceId: null,
      }),
    ).toBeNull();
    expect(eventsTrace).not.toHaveBeenCalled();
    expect(legacyTrace).not.toHaveBeenCalled();
  });

  it.each([
    { ...execution, projectId: "other-project" },
    { ...execution, id: "other-execution" },
    {
      ...execution,
      metadata: { ...execution.metadata, target_trace_id: "other-submission" },
    },
    {
      ...execution,
      metadata: {
        ...execution.metadata,
        target_observation_id: "other-evidence",
      },
    },
    { ...execution, metadata: {} },
    {
      ...execution,
      metadata: { ...execution.metadata, evaluator_test: "true" },
    },
    { ...execution, metadata: { ...execution.metadata, evaluator_test: true } },
  ])(
    "rejects mismatched identity or test provenance without another lookup",
    async (invalidExecution) => {
      eventsTrace.mockResolvedValue(invalidExecution);
      expect(await getEvaluationExecutionReasoning(score)).toBeNull();
      expect(legacyTrace).not.toHaveBeenCalled();
    },
  );

  it.each([
    undefined,
    null,
    "invalid JSON",
    {},
    { reasoning: "placeholder" },
    { reasoning: "" },
  ])(
    "returns no reasoning for missing or invalid linked output %j",
    async (output) => {
      eventsTrace.mockResolvedValue({ ...execution, output });
      expect(await getEvaluationExecutionReasoning(score)).toBeNull();
    },
  );

  it("returns no reasoning if both repositories have no linked execution", async () => {
    eventsTrace.mockResolvedValue(undefined);
    legacyTrace.mockResolvedValue(undefined);
    expect(await getEvaluationExecutionReasoning(score)).toBeNull();
  });

  it("does not fall back after an execution read fails", async () => {
    eventsTrace.mockRejectedValue(new Error("unavailable"));
    expect(await getEvaluationExecutionReasoning(score)).toBeNull();
    expect(legacyTrace).not.toHaveBeenCalled();
  });
});
