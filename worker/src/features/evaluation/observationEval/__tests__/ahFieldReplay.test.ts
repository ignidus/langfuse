import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AhFieldCheckpoint, AhFieldPublisher } from "../ahFieldPublisher";

const mocks = vi.hoisted(() => ({ findFirst: vi.fn(), run: vi.fn() }));
vi.mock("@langfuse/shared/src/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@langfuse/shared/src/db")>()),
  prisma: { jobExecution: { findFirst: mocks.findFirst } },
}));
vi.mock("../../evalService", () => ({ runLLMAsJudgeEvaluation: mocks.run }));
import { processObservationEval } from "../observationEvalProcessor";
import { createMockEvalExecutionDeps } from "../../evalExecutionDeps";

beforeEach(() => vi.clearAllMocks());

describe("completed AH evaluation replay", () => {
  it("publishes a saved result after job completion without calling the model or rewriting scores", async () => {
    mocks.findFirst.mockResolvedValue({
      id: "job-1",
      projectId: "project-1",
      status: "COMPLETED",
      jobInputTraceId: "trace-1",
      jobInputObservationId: "obs-1",
    });
    const checkpoint: AhFieldCheckpoint = {
      projectId: "project-1",
      jobExecutionId: "job-1",
      publication_id: "ah:project-1:job-1",
      score_timestamp: "2026-12-01T10:00:00.000Z",
      traceId: "trace-1",
      observationId: "obs-1",
      environment: "production",
      evaluatorId: "eval-1",
      evaluatorName: "AH Field Accuracy - Submission Identity & Contact",
      category: "identity_contact",
      published: false,
      scoresSaved: true,
      result: {
        scores: [
          {
            name: "identity",
            dataType: "CATEGORICAL",
            value: "correct",
            comment: "saved full explanation",
          },
        ],
        executionTraceId: "execution-1",
        metadata: {},
        evaluationContext: { evaluatorExecutionIsTest: false },
      },
    };
    const publisher: AhFieldPublisher = {
      category: vi.fn(),
      load: vi.fn().mockResolvedValue(checkpoint),
      save: vi.fn(),
      publish: vi
        .fn()
        .mockRejectedValueOnce(new Error("temporary failure"))
        .mockResolvedValue(undefined),
    };
    const uploadScore = vi.fn();
    const params = {
      event: {
        projectId: "project-1",
        jobExecutionId: "job-1",
        observationS3Path: "unused",
      },
      executionType: "LLM_AS_JUDGE" as const,
      deps: {
        ahFieldPublisher: publisher,
        downloadObservationFromS3: vi.fn(),
        evalExecutionDeps: createMockEvalExecutionDeps({ uploadScore }),
      },
    };
    await expect(processObservationEval(params)).rejects.toThrow(
      "temporary failure",
    );
    expect(await processObservationEval(params)).toBe("completed");
    expect(publisher.publish).toHaveBeenCalledTimes(2);
    expect(publisher.save).toHaveBeenCalledWith({
      ...checkpoint,
      published: true,
    });
    expect(mocks.run).not.toHaveBeenCalled();
    expect(uploadScore).not.toHaveBeenCalled();
    expect(params.deps.downloadObservationFromS3).not.toHaveBeenCalled();
  });

  it("rejects a checkpoint for a different target before publishing", async () => {
    mocks.findFirst.mockResolvedValue({
      status: "COMPLETED",
      jobInputTraceId: "trace-1",
      jobInputObservationId: "obs-1",
    });
    const publisher: AhFieldPublisher = {
      category: vi.fn(),
      load: vi.fn().mockResolvedValue({
        projectId: "project-1",
        jobExecutionId: "job-1",
        traceId: "wrong",
        observationId: "obs-1",
      }),
      save: vi.fn(),
      publish: vi.fn(),
    };
    await expect(
      processObservationEval({
        event: {
          projectId: "project-1",
          jobExecutionId: "job-1",
          observationS3Path: "unused",
        },
        executionType: "LLM_AS_JUDGE",
        deps: {
          ahFieldPublisher: publisher,
          downloadObservationFromS3: vi.fn(),
          evalExecutionDeps: createMockEvalExecutionDeps(),
        },
      }),
    ).rejects.toThrow("target mismatch");
    expect(publisher.publish).not.toHaveBeenCalled();
    expect(mocks.run).not.toHaveBeenCalled();
  });
});
