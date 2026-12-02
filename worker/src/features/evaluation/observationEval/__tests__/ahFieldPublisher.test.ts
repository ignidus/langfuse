import { beforeEach, describe, expect, it, vi } from "vitest";
import { completeEvalExecution } from "../../evalCompletion";
import { createMockEvalExecutionDeps } from "../../evalExecutionDeps";
import {
  completeAhFieldPublication,
  createAhFieldPublisher,
  type AhFieldCheckpoint,
  type AhFieldAttempt,
} from "../ahFieldPublisher";

const mocks = vi.hoisted(() => ({
  send: vi.fn(),
  uploadJson: vi.fn(),
  download: vi.fn(),
  listFiles: vi.fn(),
  eventsTrace: vi.fn(),
  legacyTrace: vi.fn(),
  env: {
    AH_FIELD_SCORE_LAMBDA_FUNCTION_NAME: "field-exploder-test",
    AH_FIELD_EVALUATOR_ID: "",
    AH_FIELD_EVALUATOR_NAME: "",
    AH_COVERAGE_FIELD_EVALUATOR_ID: "",
    AH_COVERAGE_FIELD_EVALUATOR_NAME: "",
    AH_OPERATIONS_FIELD_EVALUATOR_ID: "",
    AH_OPERATIONS_FIELD_EVALUATOR_NAME: "",
  },
}));

vi.mock("../../../../env", () => ({ env: mocks.env }));
vi.mock("@aws-sdk/client-lambda", () => ({
  LambdaClient: class {
    send = mocks.send;
  },
  InvokeCommand: class {
    constructor(public input: unknown) {}
  },
}));
vi.mock("../../s3StorageClient", () => ({
  getEvalS3StorageClient: () => mocks,
}));
vi.mock("@langfuse/shared/src/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@langfuse/shared/src/server")>()),
  getTraceByIdFromEventsTable: mocks.eventsTrace,
  getTraceByIdFromTracesTable: mocks.legacyTrace,
}));

const categories = [
  ["identity_contact", "AH Field Accuracy - Submission Identity & Contact"],
  [
    "coverage_claims_documents",
    "AH Field Accuracy - Coverage, Claims & Required Documents",
  ],
  [
    "operations_class_staffing",
    "AH Field Accuracy - Operations, Class & Staffing",
  ],
] as const;

function checkpoint(
  category: AhFieldCheckpoint["category"] = "identity_contact",
): AhFieldCheckpoint {
  return {
    projectId: "project-test",
    jobExecutionId: "job-test",
    publication_id: "ah:project-test:job-test",
    score_timestamp: "2026-12-01T10:00:00.000Z",
    traceId: "submission-test",
    observationId: "evidence-test",
    environment: "default",
    evaluatorId: "evaluator-test",
    evaluatorName: categories.find(([key]) => key === category)![1],
    category,
    published: false,
    scoresSaved: false,
    result: {
      scores: [
        {
          name: "field-accuracy",
          dataType: "CATEGORICAL",
          value: "incorrect",
          comment: JSON.stringify({
            category: "Submission Identity and Contact",
            overall_verdict: "incorrect",
            fields: [
              {
                field: "policy_number",
                workato_value: "123",
                original_pdf_value: "124",
                verdict: "incorrect",
                review_fail_reason: "Final digit differs",
                pdf_page_question: "Page 2, policy number",
                was_blank: false,
              },
            ],
            overall_reason: "total=1, correct=0, needs_review=0, incorrect=1",
          }),
        },
      ],
      executionTraceId: "execution-test",
      metadata: {
        target_trace_id: "submission-test",
        target_observation_id: "evidence-test",
      },
      evaluationContext: {
        evaluatorId: "evaluator-test",
        evaluatorExecutionIsTest: false,
      },
    },
  };
}

function successfulWriteBody() {
  return {
    mode: "write",
    publication_id: "ah:project-test:job-test",
    score_timestamp: "2026-12-01T10:00:00.000Z",
    evaluated_field_count: 1,
    created_scores: [{ field: "policy_number", field_review_http_status: 200 }],
    created_dashboard_counts: [
      { verdict: "correct", count: 0, dashboard_http_status: 200 },
      { verdict: "needs_review", count: 0, dashboard_http_status: 200 },
      { verdict: "incorrect", count: 1, dashboard_http_status: 200 },
    ],
    created_dashboard_quality_score: { dashboard_http_status: 200 },
  };
}

function startedAttempt(): AhFieldAttempt {
  const {
    result,
    published: _published,
    scoresSaved: _scoresSaved,
    ...context
  } = checkpoint();
  return {
    ...context,
    phase: "started",
    executionTraceId: result.executionTraceId,
    scoreName: result.scores[0].name,
    executionMetadata: {
      ...result.metadata,
      job_execution_id: context.jobExecutionId,
    },
    evaluationContext: result.evaluationContext,
  };
}

function lambdaResponse(body = successfulWriteBody()) {
  return {
    StatusCode: 200,
    Payload: Buffer.from(
      JSON.stringify({
        statusCode: 200,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
    ),
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  Object.assign(mocks.env, {
    AH_FIELD_SCORE_LAMBDA_FUNCTION_NAME: "field-exploder-test",
    AH_FIELD_EVALUATOR_ID: "",
    AH_FIELD_EVALUATOR_NAME: "",
  });
  mocks.listFiles.mockResolvedValue([]);
  mocks.uploadJson.mockResolvedValue(undefined);
  mocks.send.mockResolvedValue(lambdaResponse());
});

describe("automatic AH field publication", () => {
  it("accepts the real nested Lambda response for 26 field and four dashboard writes", async () => {
    const pending = checkpoint();
    const output = JSON.parse(pending.result.scores[0].comment!);
    const firstField = output.fields[0];
    output.fields = Array.from({ length: 26 }, (_, index) => ({
      ...firstField,
      field: `identifier_${index}`,
    }));
    pending.result.scores[0].comment = JSON.stringify(output);
    mocks.send.mockResolvedValueOnce({
      StatusCode: 200,
      Payload: Buffer.from(
        JSON.stringify({
          statusCode: 200,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            mode: "write",
            publication_id: pending.publication_id,
            score_timestamp: pending.score_timestamp,
            evaluated_field_count: 26,
            created_scores: output.fields.map(
              ({ field }: { field: string }) => ({
                field,
                field_review_http_status: 200,
              }),
            ),
            created_dashboard_counts: [
              { verdict: "correct", count: 0, dashboard_http_status: 200 },
              { verdict: "needs_review", count: 0, dashboard_http_status: 200 },
              { verdict: "incorrect", count: 26, dashboard_http_status: 200 },
            ],
            created_dashboard_quality_score: { dashboard_http_status: 200 },
          }),
        }),
      ),
    });
    await expect(
      createAhFieldPublisher().publish(pending),
    ).resolves.toBeUndefined();
  });

  it.each(categories)(
    "persists category comment and publishes direct JSON for %s",
    async (category, name) => {
      const publisher = createAhFieldPublisher();
      expect(publisher.category("evaluator-test", name)).toBe(category);
      expect(
        publisher.category("evaluator-test", name.replace(" - ", " \u2013 ")),
      ).toBe(category);
      const pending = checkpoint(category);
      const uploadScore = vi.fn().mockResolvedValue(undefined);
      const deps = createMockEvalExecutionDeps({
        uploadScore,
        enqueueScoreIngestion: vi.fn(),
        updateJobExecution: vi.fn(),
      });
      await publisher.save(pending);
      await completeAhFieldPublication(pending, publisher, (result) =>
        completeEvalExecution({
          projectId: pending.projectId,
          jobExecutionId: pending.jobExecutionId,
          traceId: pending.traceId,
          observationId: pending.observationId,
          environment: pending.environment,
          result,
          deps,
        }),
      );
      expect(uploadScore.mock.calls[0][0].event.body.comment).toBe(
        pending.result.scores[0].comment,
      );
      const command = mocks.send.mock.calls[0][0].input;
      expect(command.InvocationType).toBe("RequestResponse");
      expect(JSON.parse(Buffer.from(command.Payload).toString())).toEqual({
        publication_id: pending.publication_id,
        score_timestamp: pending.score_timestamp,
        trace_id: pending.traceId,
        observation_id: pending.observationId,
        evaluator_json: pending.result.scores[0].comment,
        evaluator_score_name: name,
        field_category: category,
        environment: "default",
        write_scores: true,
        write_dashboard_scores_only: false,
        render_html: false,
      });
      expect(mocks.uploadJson.mock.calls.at(-1)![1].published).toBe(true);
    },
  );

  it.each([
    "placeholder",
    "invalid json",
    "{}",
    JSON.stringify({ fields: [] }),
  ])(
    "surfaces invalid explanation %s without losing the completed result",
    async (comment) => {
      const pending = checkpoint();
      pending.result.scores[0].comment = comment;
      const publisher = createAhFieldPublisher();
      const saveScores = vi.fn();
      await publisher.save(pending);
      await expect(
        completeAhFieldPublication(pending, publisher, saveScores),
      ).rejects.toThrow();
      expect(saveScores).toHaveBeenCalledWith(pending.result);
      expect(mocks.uploadJson.mock.calls[0][1].result.scores[0].comment).toBe(
        comment,
      );
      expect(mocks.send).not.toHaveBeenCalled();
    },
  );

  it.each([
    { StatusCode: 202 },
    { StatusCode: 200, FunctionError: "Unhandled", Payload: Buffer.from("{}") },
    {
      StatusCode: 200,
      Payload: Buffer.from(JSON.stringify({ statusCode: 500, body: "failed" })),
    },
    {
      StatusCode: 200,
      Payload: Buffer.from(JSON.stringify({ writes: [{ status_code: 400 }] })),
    },
    {
      StatusCode: 200,
      Payload: Buffer.from(JSON.stringify({ success: false })),
    },
    {
      StatusCode: 200,
      Payload: Buffer.from(JSON.stringify({ success: true })),
    },
    {
      StatusCode: 200,
      Payload: Buffer.from(JSON.stringify({ statusCode: 200 })),
    },
    { StatusCode: 200, Payload: Buffer.from("{}") },
  ])(
    "rejects unsuccessful Lambda result %# and permits model-free replay",
    async (response) => {
      const publisher = createAhFieldPublisher();
      const pending = checkpoint();
      mocks.send.mockResolvedValueOnce(response);
      await publisher.save(pending);
      await expect(
        completeAhFieldPublication(pending, publisher, vi.fn()),
      ).rejects.toThrow();
      const key = mocks.uploadJson.mock.calls[0][0];
      mocks.listFiles.mockResolvedValue([{ file: key }]);
      mocks.download.mockResolvedValue(JSON.stringify(pending));
      const restored = await publisher.load(
        pending.projectId,
        pending.jobExecutionId,
      );
      await completeAhFieldPublication(restored!, publisher, vi.fn());
      expect(mocks.send).toHaveBeenCalledTimes(2);
      expect(mocks.uploadJson.mock.calls.at(-1)![1].published).toBe(true);
    },
  );

  it("does not republish a completed checkpoint", async () => {
    const saveScores = vi.fn();
    await completeAhFieldPublication(
      { ...checkpoint(), published: true },
      createAhFieldPublisher(),
      saveScores,
    );
    expect(saveScores).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("preserves configured ID precedence and does not route unrelated evaluators", () => {
    mocks.env.AH_FIELD_EVALUATOR_ID = "configured";
    expect(
      createAhFieldPublisher().category("different", categories[0][1]),
    ).toBeUndefined();
    expect(
      createAhFieldPublisher().category("configured", "Renamed evaluator"),
    ).toBe("identity_contact");
    expect(
      createAhFieldPublisher().category("different", "Unrelated"),
    ).toBeUndefined();
  });

  it("surfaces missing Lambda configuration", async () => {
    mocks.env.AH_FIELD_SCORE_LAMBDA_FUNCTION_NAME = "";
    await expect(
      createAhFieldPublisher().publish(checkpoint()),
    ).rejects.toThrow("not configured");
  });

  it("rejects obsolete generic write-status responses", async () => {
    mocks.send.mockResolvedValueOnce({
      StatusCode: 200,
      Payload: Buffer.from(
        JSON.stringify({
          statusCode: 200,
          body: JSON.stringify({
            writes: [{ status_code: 200, response: { id: "field-score-1" } }],
            errors: [],
          }),
        }),
      ),
    });
    await expect(
      createAhFieldPublisher().publish(checkpoint()),
    ).rejects.toThrow("unrecognized write response");
  });

  it("accepts 201 and other successful 2xx write acknowledgements", async () => {
    const body = successfulWriteBody();
    body.created_scores[0].field_review_http_status = 201;
    body.created_dashboard_counts[0].dashboard_http_status = 202;
    body.created_dashboard_quality_score.dashboard_http_status = 204;
    mocks.send.mockResolvedValueOnce(lambdaResponse(body));
    await expect(
      createAhFieldPublisher().publish(checkpoint()),
    ).resolves.toBeUndefined();
  });

  it.each(["publication_id", "score_timestamp"] as const)(
    "rejects mismatched publication context %s",
    async (key) => {
      const body = successfulWriteBody();
      body[key] =
        key === "publication_id"
          ? "other-publication"
          : "2026-12-02T10:00:00.000Z";
      mocks.send.mockResolvedValueOnce(lambdaResponse(body));
      await expect(
        createAhFieldPublisher().publish(checkpoint()),
      ).rejects.toThrow("unrecognized write response");
    },
  );

  it.each([
    {
      name: "failed field write",
      alter: (body: ReturnType<typeof successfulWriteBody>) => {
        body.created_scores[0].field_review_http_status = 500;
      },
    },
    {
      name: "missing field write",
      alter: (body: ReturnType<typeof successfulWriteBody>) => {
        body.created_scores = [];
      },
    },
    {
      name: "unrelated field write",
      alter: (body: ReturnType<typeof successfulWriteBody>) => {
        body.created_scores[0].field = "another_field";
      },
    },
    {
      name: "duplicate field write",
      alter: (body: ReturnType<typeof successfulWriteBody>) => {
        body.created_scores.push(body.created_scores[0]);
      },
    },
    {
      name: "incorrect evaluated count",
      alter: (body: ReturnType<typeof successfulWriteBody>) => {
        body.evaluated_field_count = 26;
      },
    },
    {
      name: "failed dashboard count",
      alter: (body: ReturnType<typeof successfulWriteBody>) => {
        body.created_dashboard_counts[0].dashboard_http_status = 500;
      },
    },
    {
      name: "wrong dashboard count",
      alter: (body: ReturnType<typeof successfulWriteBody>) => {
        body.created_dashboard_counts[0].count = 1;
      },
    },
    {
      name: "duplicate dashboard verdict",
      alter: (body: ReturnType<typeof successfulWriteBody>) => {
        body.created_dashboard_counts[0].verdict = "incorrect";
      },
    },
    {
      name: "failed quality score",
      alter: (body: ReturnType<typeof successfulWriteBody>) => {
        body.created_dashboard_quality_score.dashboard_http_status = 500;
      },
    },
  ])("retains the result when Lambda reports $name", async ({ alter }) => {
    const body = successfulWriteBody();
    alter(body);
    mocks.send.mockResolvedValueOnce(lambdaResponse(body));
    const publisher = createAhFieldPublisher();
    const pending = checkpoint();
    await publisher.save(pending);
    await expect(
      completeAhFieldPublication(pending, publisher, vi.fn()),
    ).rejects.toThrow("unrecognized write response");
    expect(mocks.uploadJson.mock.calls.at(-1)![1]).toMatchObject({
      published: false,
      scoresSaved: true,
      result: pending.result,
    });
  });

  it("retains the saved explanation after a Lambda transport failure", async () => {
    const publisher = createAhFieldPublisher();
    const pending = checkpoint();
    mocks.send.mockRejectedValueOnce(new Error("AccessDenied"));
    await publisher.save(pending);
    const saveScores = vi.fn();
    await expect(
      completeAhFieldPublication(pending, publisher, saveScores),
    ).rejects.toThrow("AccessDenied");
    const retained = mocks.uploadJson.mock.calls.at(-1)![1];
    expect(retained.scoresSaved).toBe(true);
    expect(retained.published).toBe(false);
    expect(retained.result.scores[0].comment).toBe(
      pending.result.scores[0].comment,
    );
    await completeAhFieldPublication(retained, publisher, saveScores);
    expect(saveScores).toHaveBeenCalledOnce();
  });

  it("does not publish if the result cannot be checkpointed", async () => {
    mocks.uploadJson.mockRejectedValueOnce(new Error("storage unavailable"));
    await expect(createAhFieldPublisher().save(checkpoint())).rejects.toThrow(
      "storage unavailable",
    );
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("rejects stored checkpoint identity mismatches", async () => {
    const publisher = createAhFieldPublisher();
    const pending = checkpoint();
    await publisher.save(pending);
    const key = mocks.uploadJson.mock.calls[0][0];
    mocks.listFiles.mockResolvedValue([{ file: key }]);
    mocks.download.mockResolvedValue(
      JSON.stringify({ ...pending, projectId: "another-project" }),
    );
    await expect(
      publisher.load(pending.projectId, pending.jobExecutionId),
    ).rejects.toThrow("identity mismatch");
  });

  it.each(["fields", "overall_reason", "overall_verdict", "category"])(
    "rejects JSON missing %s",
    async (key) => {
      const pending = checkpoint();
      const result = JSON.parse(pending.result.scores[0].comment!);
      delete result[key];
      pending.result.scores[0].comment = JSON.stringify(result);
      await expect(createAhFieldPublisher().publish(pending)).rejects.toThrow(
        "required field results",
      );
      expect(mocks.send).not.toHaveBeenCalled();
    },
  );

  it("rejects placeholder JSON reasoning and test executions", async () => {
    const pending = checkpoint();
    const result = JSON.parse(pending.result.scores[0].comment!);
    result.overall_reason = "placeholder";
    pending.result.scores[0].comment = JSON.stringify(result);
    await expect(createAhFieldPublisher().publish(pending)).rejects.toThrow(
      "required field results",
    );
    pending.result.evaluationContext.evaluatorExecutionIsTest = true;
    await expect(createAhFieldPublisher().publish(pending)).rejects.toThrow(
      "non-test",
    );
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it.each(["events", "legacy"])(
    "recovers only the exact existing %s execution with full field JSON",
    async (storage) => {
      const attempt = startedAttempt();
      const execution = {
        id: attempt.executionTraceId,
        projectId: attempt.projectId,
        metadata: attempt.executionMetadata,
        output: {
          score: "incorrect",
          scoreExplanation: checkpoint().result.scores[0].comment,
        },
      };
      mocks.eventsTrace.mockResolvedValue(
        storage === "events" ? execution : undefined,
      );
      mocks.legacyTrace.mockResolvedValue(execution);
      const recovered = await createAhFieldPublisher().recover!(attempt);
      expect(recovered).toMatchObject({
        executionTraceId: attempt.executionTraceId,
        scores: [
          {
            value: "incorrect",
            comment: checkpoint().result.scores[0].comment,
          },
        ],
      });
      expect(
        storage === "events" ? mocks.eventsTrace : mocks.legacyTrace,
      ).toHaveBeenCalledWith({
        projectId: attempt.projectId,
        traceId: attempt.executionTraceId,
        renderingProps: { truncated: false, shouldJsonParse: true },
      });
    },
  );

  it.each([
    { projectId: "another-project" },
    { id: "another-execution" },
    { metadata: { target_trace_id: "another-target" } },
    {
      metadata: {
        ...startedAttempt().executionMetadata,
        evaluator_test: "true",
      },
    },
    { output: { score: "incorrect", scoreExplanation: "placeholder" } },
  ])(
    "does not recover mismatched or untrustworthy execution %#",
    async (overrides) => {
      const attempt = startedAttempt();
      mocks.eventsTrace.mockResolvedValue({
        id: attempt.executionTraceId,
        projectId: attempt.projectId,
        metadata: attempt.executionMetadata,
        output: {
          score: "incorrect",
          scoreExplanation: checkpoint().result.scores[0].comment,
        },
        ...overrides,
      });
      await expect(
        createAhFieldPublisher().recover!(attempt),
      ).resolves.toBeNull();
      expect(mocks.legacyTrace).not.toHaveBeenCalled();
    },
  );

  it("reuses publication identity and timestamp when publication is retried on another day", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const publisher = createAhFieldPublisher();
      const pending = checkpoint();
      vi.setSystemTime(new Date("2026-12-01T23:59:00Z"));
      mocks.send.mockRejectedValueOnce(new Error("ambiguous timeout"));
      await expect(
        completeAhFieldPublication(pending, publisher, vi.fn()),
      ).rejects.toThrow();
      const retained = mocks.uploadJson.mock.calls.at(-1)![1];
      vi.setSystemTime(new Date("2026-12-02T00:01:00Z"));
      await completeAhFieldPublication(retained, publisher, vi.fn());
      for (const [command] of mocks.send.mock.calls) {
        const payload = JSON.parse(
          Buffer.from(command.input.Payload).toString(),
        );
        expect(payload.publication_id).toBe(pending.publication_id);
        expect(payload.score_timestamp).toBe(pending.score_timestamp);
      }
    } finally {
      vi.useRealTimers();
    }
  });
});
