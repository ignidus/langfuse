import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import { z } from "zod";
import { env } from "../../../env";
import { getEvalS3StorageClient } from "../s3StorageClient";
import type { EvalExecutionResult } from "../evalCompletion";
import {
  getTraceByIdFromEventsTable,
  getTraceByIdFromTracesTable,
} from "@langfuse/shared/src/server";

const verdict = z.enum(["correct", "needs_review", "incorrect"]);
const successfulStatus = z.number().int().min(200).max(299);
const lambdaEnvelope = z.object({
  statusCode: z.literal(200),
  body: z.string(),
});
const lambdaWriteResult = z.object({
  mode: z.literal("write"),
  publication_id: z.string(),
  score_timestamp: z.iso.datetime(),
  evaluated_field_count: z.number().int().nonnegative(),
  created_scores: z.array(
    z.object({
      field: z.string(),
      field_review_http_status: successfulStatus,
    }),
  ),
  created_dashboard_counts: z
    .array(
      z.object({
        verdict,
        count: z.number().int().nonnegative(),
        dashboard_http_status: successfulStatus,
      }),
    )
    .length(3),
  created_dashboard_quality_score: z.object({
    dashboard_http_status: successfulStatus,
  }),
});
const notPlaceholder = (value: string) => value.trim() !== "placeholder";
const fieldResult = z
  .object({
    category: z.string().trim().min(1).refine(notPlaceholder),
    overall_verdict: verdict,
    fields: z
      .array(
        z
          .object({
            field: z.string().min(1).refine(notPlaceholder),
            workato_value: z.unknown().refine((value) => value !== undefined),
            original_pdf_value: z
              .unknown()
              .refine((value) => value !== undefined),
            verdict,
            review_fail_reason: z.string().refine(notPlaceholder),
            pdf_page_question: z.string().refine(notPlaceholder),
            was_blank: z.boolean(),
          })
          .loose(),
      )
      .min(1),
    overall_reason: z.string().trim().min(1).refine(notPlaceholder),
  })
  .loose();

const savedScore = z.object({
  name: z.string(),
  comment: z.string().nullish(),
  configId: z.string().nullish(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
const savedResult = z.object({
  scores: z
    .array(
      z.union([
        savedScore.extend({
          dataType: z.literal("CATEGORICAL"),
          value: z.string(),
        }),
        savedScore.extend({
          dataType: z.literal("NUMERIC"),
          value: z.number(),
        }),
        savedScore.extend({
          dataType: z.literal("BOOLEAN"),
          value: z.union([z.literal(0), z.literal(1)]),
        }),
        savedScore.extend({ dataType: z.literal("TEXT"), value: z.string() }),
        savedScore.extend({
          dataType: z.undefined().optional(),
          value: z.union([z.number(), z.string()]),
        }),
      ]),
    )
    .min(1),
  executionTraceId: z.string(),
  metadata: z.record(z.string(), z.string()),
  evaluationContext: z.object({
    evaluatorId: z.string().optional(),
    evaluationRuleId: z.string().optional(),
    evaluatorExecutionIsTest: z.boolean(),
  }),
});

const checkpointSchema = z.object({
  projectId: z.string(),
  jobExecutionId: z.string(),
  publication_id: z.string(),
  score_timestamp: z.iso.datetime(),
  traceId: z.string().nullable(),
  observationId: z.string().nullable(),
  environment: z.string(),
  evaluatorId: z.string(),
  evaluatorName: z.string(),
  category: z.enum([
    "identity_contact",
    "coverage_claims_documents",
    "operations_class_staffing",
  ]),
  result: savedResult,
  scoresSaved: z.boolean().default(false),
  published: z.boolean(),
});

const attemptSchema = checkpointSchema
  .omit({ result: true, scoresSaved: true, published: true })
  .extend({
    phase: z.enum(["started", "provider_failed"]),
    executionTraceId: z.string(),
    scoreName: z.string(),
    executionMetadata: z.record(z.string(), z.string()),
    evaluationContext: savedResult.shape.evaluationContext,
  });
export type AhFieldAttempt = z.infer<typeof attemptSchema>;
export const ahPublicationId = (projectId: string, jobExecutionId: string) =>
  `ah:${encodeURIComponent(projectId)}:${encodeURIComponent(jobExecutionId)}`;

export type AhFieldCheckpoint = z.infer<typeof checkpointSchema>;
export type AhFieldPublisher = {
  loadAttempt?(
    projectId: string,
    jobExecutionId: string,
  ): Promise<AhFieldAttempt | null>;
  saveAttempt?(attempt: AhFieldAttempt): Promise<void>;
  recover?(attempt: AhFieldAttempt): Promise<EvalExecutionResult | null>;
  category(
    evaluatorId: string,
    evaluatorName: string,
  ): AhFieldCheckpoint["category"] | undefined;
  load(
    projectId: string,
    jobExecutionId: string,
  ): Promise<AhFieldCheckpoint | null>;
  save(checkpoint: AhFieldCheckpoint): Promise<void>;
  publish(checkpoint: AhFieldCheckpoint): Promise<void>;
};

const client = new LambdaClient({
  requestHandler: { requestTimeout: 900_000 },
});

export class AhFieldPublicationError extends Error {
  constructor(cause: unknown) {
    super(
      cause instanceof Error ? cause.message : "AH field publication failed",
      { cause },
    );
    this.name = "AhFieldPublicationError";
  }
}

export function createAhFieldPublisher(): AhFieldPublisher {
  const path = (projectId: string, jobExecutionId: string) =>
    `eval-publications/${encodeURIComponent(projectId)}/${encodeURIComponent(jobExecutionId)}/result.json`;
  return {
    async loadAttempt(projectId, jobExecutionId) {
      try {
        const key = path(projectId, jobExecutionId).replace(
          "/result.json",
          "/attempt.json",
        );
        const storage = getEvalS3StorageClient();
        if (!(await storage.listFiles(key)).some(({ file }) => file === key))
          return null;
        const attempt = attemptSchema.parse(
          JSON.parse(await storage.download(key)),
        );
        if (
          attempt.projectId !== projectId ||
          attempt.jobExecutionId !== jobExecutionId ||
          attempt.publication_id !== ahPublicationId(projectId, jobExecutionId)
        )
          throw new Error("AH publication attempt identity mismatch");
        return attempt;
      } catch (error) {
        throw new AhFieldPublicationError(error);
      }
    },
    async saveAttempt(attempt) {
      try {
        attemptSchema.parse(attempt);
        await getEvalS3StorageClient().uploadJson(
          path(attempt.projectId, attempt.jobExecutionId).replace(
            "/result.json",
            "/attempt.json",
          ),
          attempt,
        );
      } catch (error) {
        throw new AhFieldPublicationError(error);
      }
    },
    async recover(attempt) {
      try {
        const params = {
          projectId: attempt.projectId,
          traceId: attempt.executionTraceId,
          renderingProps: { truncated: false, shouldJsonParse: true },
        };
        const execution =
          (await getTraceByIdFromEventsTable(params).catch(() => null)) ??
          (await getTraceByIdFromTracesTable(params));
        if (
          !execution ||
          execution.projectId !== attempt.projectId ||
          execution.id !== attempt.executionTraceId ||
          execution.metadata?.target_trace_id !== attempt.traceId ||
          (execution.metadata?.target_observation_id ?? null) !==
            attempt.observationId ||
          execution.metadata?.job_execution_id !== attempt.jobExecutionId ||
          execution.metadata?.evaluator_test === true ||
          execution.metadata?.evaluator_test === "true"
        )
          return null;
        const output: unknown =
          typeof execution.output === "string"
            ? JSON.parse(execution.output)
            : execution.output;
        const parsed = z
          .object({
            score: verdict,
            scoreExplanation: z.string().optional(),
            reasoning: z.string().optional(),
          })
          .safeParse(output);
        if (!parsed.success) return null;
        const comment = parsed.data.scoreExplanation ?? parsed.data.reasoning;
        if (!comment) return null;
        const fields = fieldResult.safeParse(JSON.parse(comment));
        if (
          !fields.success ||
          fields.data.overall_verdict !== parsed.data.score
        )
          return null;
        return {
          scores: [
            {
              name: attempt.scoreName,
              dataType: "CATEGORICAL",
              value: parsed.data.score,
              comment,
            },
          ],
          executionTraceId: attempt.executionTraceId,
          metadata: attempt.executionMetadata,
          evaluationContext: attempt.evaluationContext,
        };
      } catch {
        return null;
      }
    },
    category(evaluatorId, evaluatorName) {
      const routes = [
        {
          id: env.AH_FIELD_EVALUATOR_ID,
          name: env.AH_FIELD_EVALUATOR_NAME,
          category: "identity_contact",
          canonical: "AH Field Accuracy - Submission Identity & Contact",
        },
        {
          id: env.AH_COVERAGE_FIELD_EVALUATOR_ID,
          name: env.AH_COVERAGE_FIELD_EVALUATOR_NAME,
          category: "coverage_claims_documents",
          canonical:
            "AH Field Accuracy - Coverage, Claims & Required Documents",
        },
        {
          id: env.AH_OPERATIONS_FIELD_EVALUATOR_ID,
          name: env.AH_OPERATIONS_FIELD_EVALUATOR_NAME,
          category: "operations_class_staffing",
          canonical: "AH Field Accuracy - Operations, Class & Staffing",
        },
      ] as const;
      return routes.find((route) =>
        route.id
          ? route.id === evaluatorId
          : route.name
            ? route.name.replace(/\u2013/g, "-") ===
              evaluatorName.replace(/\u2013/g, "-")
            : route.canonical === evaluatorName.replace(/\u2013/g, "-"),
      )?.category;
    },
    async load(projectId, jobExecutionId) {
      try {
        const key = path(projectId, jobExecutionId);
        const storage = getEvalS3StorageClient();
        const files = await storage.listFiles(key);
        if (!files.some(({ file }) => file === key)) return null;
        const checkpoint = checkpointSchema.parse(
          JSON.parse(await storage.download(key)),
        );
        if (
          checkpoint.projectId !== projectId ||
          checkpoint.jobExecutionId !== jobExecutionId ||
          checkpoint.publication_id !==
            ahPublicationId(projectId, jobExecutionId)
        )
          throw new Error("AH publication checkpoint identity mismatch");
        return checkpoint;
      } catch (error) {
        throw new AhFieldPublicationError(error);
      }
    },
    async save(checkpoint) {
      try {
        checkpointSchema.parse(checkpoint);
        await getEvalS3StorageClient().uploadJson(
          path(checkpoint.projectId, checkpoint.jobExecutionId),
          checkpoint,
        );
      } catch (error) {
        throw new AhFieldPublicationError(error);
      }
    },
    async publish(checkpoint) {
      if (!env.AH_FIELD_SCORE_LAMBDA_FUNCTION_NAME)
        throw new Error("AH field publisher Lambda function is not configured");
      if (
        !checkpoint.traceId ||
        !checkpoint.observationId ||
        checkpoint.result.evaluationContext.evaluatorExecutionIsTest
      )
        throw new Error(
          "AH field publication requires a non-test target trace and observation",
        );
      const explanations = checkpoint.result.scores.map(
        (score) => score.comment,
      );
      if (
        explanations.some(
          (comment) => !comment?.trim() || comment.trim() === "placeholder",
        )
      )
        throw new Error(
          "AH field evaluator explanation is missing or placeholder",
        );
      if (new Set(explanations).size !== 1)
        throw new Error("AH field evaluator returned conflicting explanations");
      let output: unknown;
      try {
        output = JSON.parse(explanations[0]!);
      } catch {
        throw new Error("AH field evaluator explanation is not valid JSON");
      }
      const parsed = fieldResult.safeParse(output);
      if (!parsed.success)
        throw new Error(
          "AH field evaluator JSON is missing required field results",
        );
      if (
        checkpoint.result.scores.some(
          (score) =>
            score.dataType !== "CATEGORICAL" ||
            score.value !== parsed.data.overall_verdict,
        )
      )
        throw new Error(
          "AH field evaluator score does not match overall_verdict",
        );
      if (
        new Set(parsed.data.fields.map((field) => field.field)).size !==
        parsed.data.fields.length
      )
        throw new Error("AH field evaluator JSON contains duplicate fields");
      const response = await client.send(
        new InvokeCommand({
          FunctionName: env.AH_FIELD_SCORE_LAMBDA_FUNCTION_NAME,
          InvocationType: "RequestResponse",
          Payload: Buffer.from(
            JSON.stringify({
              trace_id: checkpoint.traceId,
              publication_id: checkpoint.publication_id,
              score_timestamp: checkpoint.score_timestamp,
              observation_id: checkpoint.observationId,
              evaluator_json: explanations[0],
              environment: checkpoint.environment,
              evaluator_score_name: checkpoint.evaluatorName,
              field_category: checkpoint.category,
              write_scores: true,
              write_dashboard_scores_only: false,
              render_html: false,
            }),
          ),
        }),
      );
      if (
        response.FunctionError ||
        response.StatusCode !== 200 ||
        !response.Payload?.length
      )
        throw new Error("AH field publisher Lambda execution failed");
      try {
        const envelope = lambdaEnvelope.parse(
          JSON.parse(Buffer.from(response.Payload).toString("utf8")),
        );
        const writes = lambdaWriteResult.parse(JSON.parse(envelope.body));
        const expectedFields = new Set(
          parsed.data.fields.map(({ field }) => field),
        );
        const returnedFields = new Set(
          writes.created_scores.map(({ field }) => field),
        );
        if (
          writes.publication_id !== checkpoint.publication_id ||
          writes.score_timestamp !== checkpoint.score_timestamp ||
          writes.evaluated_field_count !== expectedFields.size ||
          writes.created_scores.length !== expectedFields.size ||
          returnedFields.size !== expectedFields.size ||
          [...returnedFields].some((field) => !expectedFields.has(field)) ||
          new Set(writes.created_dashboard_counts.map((entry) => entry.verdict))
            .size !== 3 ||
          writes.created_dashboard_counts.some(
            (entry) =>
              entry.count !==
              parsed.data.fields.filter(
                (field) => field.verdict === entry.verdict,
              ).length,
          )
        )
          throw new Error("Write result does not match the evaluated fields");
      } catch {
        throw new Error(
          "AH field publisher returned an unsuccessful or unrecognized write response",
        );
      }
    },
  };
}

export async function completeAhFieldPublication(
  checkpoint: AhFieldCheckpoint,
  publisher: AhFieldPublisher,
  saveScores: (result: EvalExecutionResult) => Promise<unknown>,
) {
  try {
    if (checkpoint.published) return;
    if (!checkpoint.scoresSaved) {
      await saveScores(checkpoint.result);
      checkpoint = { ...checkpoint, scoresSaved: true };
      await publisher.save(checkpoint);
    }
    await publisher.publish(checkpoint);
    await publisher.save({ ...checkpoint, published: true });
  } catch (error) {
    throw new AhFieldPublicationError(error);
  }
}
