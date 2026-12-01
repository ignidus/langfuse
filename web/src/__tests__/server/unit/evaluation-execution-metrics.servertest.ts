import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  convertEventsObservation,
  convertObservation,
} from "../../../../../packages/shared/src/server/repositories/observations_converters";
import type {
  EventsObservationRecordReadType,
  ObservationRecordReadType,
} from "@langfuse/shared/src/server";
import { getEvaluationExecutionMetrics } from "@/src/features/scores/server/evaluationExecutionMetrics";

const { eventsReader, legacyReader, warn } = vi.hoisted(() => ({
  eventsReader: vi.fn(),
  legacyReader: vi.fn(),
  warn: vi.fn(),
}));

vi.mock("@langfuse/shared/src/server", () => ({
  getObservationsForTraceFromEventsTable: eventsReader,
  getObservationsForTrace: legacyReader,
  logger: { warn },
}));

const params = { projectId: "project-1", executionTraceId: "execution-1" };
const startTime = "2026-12-01 10:00:00.000";
const endTime = "2026-12-01 10:00:02.500";

function fromStorage(
  storage: "events" | "legacy",
  end: string | null,
  cost: string | null,
) {
  const record = {
    id: "generation-1",
    project_id: params.projectId,
    trace_id: params.executionTraceId,
    type: "GENERATION",
    start_time: startTime,
    end_time: end,
    cost_details: cost === null ? {} : { total: cost },
    usage_details: {},
    provided_usage_details: {},
    provided_cost_details: {},
  } as unknown as ObservationRecordReadType;
  return storage === "events"
    ? convertEventsObservation(
        record as EventsObservationRecordReadType,
        { truncated: false, shouldJsonParse: false },
        true,
      )
    : convertObservation(record);
}

function mockStorage(
  storage: "events" | "legacy",
  observations: ReturnType<typeof convertObservation>[],
) {
  eventsReader.mockResolvedValue({
    observations: storage === "events" ? observations : [],
    totalCount: storage === "events" ? observations.length : 0,
  });
  legacyReader.mockResolvedValue(observations);
}

beforeEach(() => vi.resetAllMocks());

describe.each(["events", "legacy"] as const)(
  "%s evaluator execution metrics",
  (storage) => {
    it("reads only the linked execution and derives milliseconds from stored timestamps", async () => {
      mockStorage(storage, [fromStorage(storage, endTime, "0.012345")]);
      expect(await getEvaluationExecutionMetrics(params)).toEqual({
        durationMs: 2500,
        estimatedCostUsd: 0.012345,
      });
      expect(eventsReader).toHaveBeenCalledWith({
        projectId: params.projectId,
        traceId: params.executionTraceId,
      });
      if (storage === "events") expect(legacyReader).not.toHaveBeenCalled();
      else
        expect(legacyReader).toHaveBeenCalledWith({
          projectId: params.projectId,
          traceId: params.executionTraceId,
          includeIO: false,
        });
    });

    it("preserves a recorded zero duration and zero model cost through the real converter", async () => {
      mockStorage(storage, [fromStorage(storage, startTime, "0")]);
      expect(await getEvaluationExecutionMetrics(params)).toEqual({
        durationMs: 0,
        estimatedCostUsd: 0,
      });
    });

    it("keeps missing timing and cost null through the real converter", async () => {
      const observation = fromStorage(storage, null, null);
      expect(observation.endTime).toBeNull();
      expect(observation.totalCost).toBeNull();
      mockStorage(storage, [observation]);
      expect(await getEvaluationExecutionMetrics(params)).toEqual({
        durationMs: null,
        estimatedCostUsd: null,
      });
    });

    it("does not manufacture runtime from an incomplete span even when other spans are complete", async () => {
      mockStorage(storage, [
        fromStorage(storage, endTime, "0.01"),
        { ...fromStorage(storage, null, null), id: "unfinished" },
      ]);
      expect(await getEvaluationExecutionMetrics(params)).toEqual({
        durationMs: null,
        estimatedCostUsd: 0.01,
      });
    });

    it("calculates execution boundaries and sums only this execution's recorded costs", async () => {
      const earlier = fromStorage(storage, endTime, "0.01");
      const later = {
        ...fromStorage(storage, endTime, "0.02"),
        id: "generation-2",
        endTime: new Date("2026-12-01T10:00:03.000Z"),
      };
      mockStorage(storage, [earlier, later]);
      expect(await getEvaluationExecutionMetrics(params)).toEqual({
        durationMs: 3000,
        estimatedCostUsd: 0.03,
      });
    });

    it.each([{ projectId: "other-project" }, { traceId: "other-execution" }])(
      "rejects scope mismatches %j",
      async (mismatch) => {
        mockStorage(storage, [
          { ...fromStorage(storage, endTime, "1"), ...mismatch },
        ]);
        expect(await getEvaluationExecutionMetrics(params)).toEqual({
          durationMs: null,
          estimatedCostUsd: null,
        });
      },
    );
  },
);

describe("execution metrics storage routing", () => {
  it("does not read any storage when the selected score has no execution link", async () => {
    expect(
      await getEvaluationExecutionMetrics({
        ...params,
        executionTraceId: null,
      }),
    ).toEqual({ durationMs: null, estimatedCostUsd: null });
    expect(eventsReader).not.toHaveBeenCalled();
    expect(legacyReader).not.toHaveBeenCalled();
  });

  it("supports events-only execution records without a legacy trace", async () => {
    mockStorage("events", [fromStorage("events", endTime, "0.02")]);
    legacyReader.mockRejectedValue(
      new Error("legacy storage must not be used"),
    );
    expect(await getEvaluationExecutionMetrics(params)).toEqual({
      durationMs: 2500,
      estimatedCostUsd: 0.02,
    });
    expect(legacyReader).not.toHaveBeenCalled();
  });

  it("does not mix legacy costs or timing into an incomplete events execution", async () => {
    mockStorage("events", [fromStorage("events", null, null)]);
    legacyReader.mockResolvedValue([fromStorage("legacy", endTime, "10")]);
    expect(await getEvaluationExecutionMetrics(params)).toEqual({
      durationMs: null,
      estimatedCostUsd: null,
    });
    expect(legacyReader).not.toHaveBeenCalled();
  });

  it("does not publish partial metrics when events results are capped", async () => {
    eventsReader.mockResolvedValue({
      observations: [fromStorage("events", endTime, "1")],
      totalCount: 2,
    });
    expect(await getEvaluationExecutionMetrics(params)).toEqual({
      durationMs: null,
      estimatedCostUsd: null,
    });
    expect(legacyReader).not.toHaveBeenCalled();
  });

  it("supports legacy-only storage when the events reader is unavailable", async () => {
    eventsReader.mockRejectedValue(new Error("events table unavailable"));
    legacyReader.mockResolvedValue([fromStorage("legacy", endTime, "0.01")]);
    expect(await getEvaluationExecutionMetrics(params)).toEqual({
      durationMs: 2500,
      estimatedCostUsd: 0.01,
    });
  });

  it("returns null metrics when neither storage has the execution", async () => {
    mockStorage("legacy", []);
    expect(await getEvaluationExecutionMetrics(params)).toEqual({
      durationMs: null,
      estimatedCostUsd: null,
    });
  });

  it("hides invalid or absent start timestamps without losing recorded cost", async () => {
    for (const start of [null, new Date(NaN)]) {
      eventsReader.mockResolvedValue({
        observations: [
          { ...fromStorage("events", endTime, "0"), startTime: start },
        ],
        totalCount: 1,
      });
      expect(await getEvaluationExecutionMetrics(params)).toEqual({
        durationMs: null,
        estimatedCostUsd: 0,
      });
    }
  });

  it("returns unavailable metrics when both readers fail", async () => {
    eventsReader.mockRejectedValue(new Error("unavailable"));
    legacyReader.mockRejectedValue(new Error("unavailable"));
    expect(await getEvaluationExecutionMetrics(params)).toEqual({
      durationMs: null,
      estimatedCostUsd: null,
    });
  });
});
