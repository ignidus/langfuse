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
  it("recovers a legacy execution if events storage is unavailable", async () => {
    eventsTrace.mockRejectedValue(new Error("events unavailable"));
    legacyTrace.mockResolvedValue({
      ...execution,
      output: JSON.stringify({ scoreExplanation: fullReasoning }),
    });
    expect(await getEvaluationExecutionReasoning(score)).toEqual({
      reasoning: fullReasoning,
      reasoningStatus: "available",
    });
    expect(legacyTrace).toHaveBeenCalledWith({
      projectId: score.projectId,
      traceId: score.executionTraceId,
      renderingProps: { truncated: false, shouldJsonParse: true },
    });
  });

  it.each([
    { output: null, status: "missing_output" },
    { output: "not json", status: "unsupported_output" },
    { output: { unexpected: "value" }, status: "unsupported_output" },
    {
      output: { scoreExplanation: { text: "not a string" } },
      status: "unsupported_output",
    },
  ])(
    "distinguishes $status from other recovery failures",
    async ({ output, status }) => {
      eventsTrace.mockResolvedValue({ ...execution, output });
      expect(await getEvaluationExecutionReasoning(score)).toEqual({
        reasoning: null,
        reasoningStatus: status,
      });
    },
  );

  it("distinguishes a mismatched execution from missing output", async () => {
    eventsTrace.mockResolvedValue({
      ...execution,
      projectId: "another-project",
    });
    expect(await getEvaluationExecutionReasoning(score)).toEqual({
      reasoning: null,
      reasoningStatus: "identity_mismatch",
    });
    expect(legacyTrace).not.toHaveBeenCalled();
  });

  it("returns the original real comment without reading any execution", async () => {
    expect(
      await getEvaluationExecutionReasoning({
        ...score,
        comment: fullReasoning,
      }),
    ).toEqual({ reasoning: fullReasoning, reasoningStatus: "available" });
    expect(eventsTrace).not.toHaveBeenCalled();
    expect(legacyTrace).not.toHaveBeenCalled();
  });

  it.each([null, "", "  ", "placeholder"])(
    "recovers missing comment %j from the exact linked execution",
    async (comment) => {
      eventsTrace.mockResolvedValue(execution);
      expect(
        await getEvaluationExecutionReasoning({ ...score, comment }),
      ).toEqual({ reasoning: fullReasoning, reasoningStatus: "available" });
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
    expect(await getEvaluationExecutionReasoning(score)).toEqual({
      reasoning: fullReasoning,
      reasoningStatus: "available",
    });
  });

  it.each(["events", "legacy"] as const)(
    "recovers full untruncated %s output from the linked execution",
    async (storage) => {
      const longReasoning = "Complete reasoning. ".repeat(10000);
      const storedExecution = {
        ...execution,
        output: JSON.stringify({
          score: "incorrect",
          scoreExplanation: longReasoning,
        }),
      };
      eventsTrace.mockResolvedValue(
        storage === "events" ? storedExecution : undefined,
      );
      legacyTrace.mockResolvedValue(storedExecution);
      expect(await getEvaluationExecutionReasoning(score)).toEqual({
        reasoning: longReasoning,
        reasoningStatus: "available",
      });
      expect(
        storage === "events" ? eventsTrace : legacyTrace,
      ).toHaveBeenCalledWith({
        projectId: score.projectId,
        traceId: score.executionTraceId,
        renderingProps: { truncated: false, shouldJsonParse: true },
      });
    },
  );

  it("reads JSON output from the same legacy execution when no events execution exists", async () => {
    eventsTrace.mockResolvedValue(undefined);
    legacyTrace.mockResolvedValue({
      ...execution,
      output: JSON.stringify(execution.output),
    });
    expect(await getEvaluationExecutionReasoning(score)).toEqual({
      reasoning: fullReasoning,
      reasoningStatus: "available",
    });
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
    ).toEqual({ reasoning: null, reasoningStatus: "missing_link" });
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
      expect(
        (await getEvaluationExecutionReasoning(score)).reasoning,
      ).toBeNull();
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
      expect(
        (await getEvaluationExecutionReasoning(score)).reasoning,
      ).toBeNull();
    },
  );

  it("returns no reasoning if both repositories have no linked execution", async () => {
    eventsTrace.mockResolvedValue(undefined);
    legacyTrace.mockResolvedValue(undefined);
    expect(await getEvaluationExecutionReasoning(score)).toEqual({
      reasoning: null,
      reasoningStatus: "missing_execution",
    });
  });

  it("reports a read failure when events fail and legacy has no execution", async () => {
    eventsTrace.mockRejectedValue(new Error("unavailable"));
    legacyTrace.mockResolvedValue(undefined);
    expect(await getEvaluationExecutionReasoning(score)).toEqual({
      reasoning: null,
      reasoningStatus: "read_error",
    });
    expect(legacyTrace).toHaveBeenCalledOnce();
  });
});
