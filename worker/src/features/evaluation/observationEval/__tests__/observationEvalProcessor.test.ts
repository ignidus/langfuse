import {
  afterEach,
  describe,
  it,
  expect,
  vi,
  beforeEach,
  type Mock,
} from "vitest";
import {
  EvalTemplateSourceCodeLanguage,
  EvalTemplateType,
  JobConfigState,
  JobExecutionStatus,
} from "@prisma/client";
import {
  processObservationEval,
  type ObservationEvalProcessorDeps,
} from "../observationEvalProcessor";
import {
  createTestObservation,
  createMockJobExecution,
  createMockJobConfiguration,
  createMockEvalTemplate,
  createMockProcessorDeps,
} from "./fixtures";
import { UnrecoverableError } from "../../../../errors/UnrecoverableError";

const lambdaSendMock = vi.hoisted(() => vi.fn());
const publicationFiles = vi.hoisted(() => new Map<string, unknown>());
vi.mock("../../s3StorageClient", () => ({
  getEvalS3StorageClient: () => ({
    uploadJson: async (key: string, value: unknown) => {
      publicationFiles.set(key, value);
    },
    listFiles: async (prefix: string) =>
      [...publicationFiles.keys()]
        .filter((key) => key.startsWith(prefix))
        .map((file) => ({ file })),
    download: async (key: string) => JSON.stringify(publicationFiles.get(key)),
  }),
}));

vi.mock("@aws-sdk/client-lambda", () => ({
  LambdaClient: class {
    send = lambdaSendMock;
  },
  InvokeCommand: class {
    constructor(public readonly input: unknown) {}
  },
}));

// Mock prisma
vi.mock("@langfuse/shared/src/db", async () => {
  const actual = await vi.importActual("@langfuse/shared/src/db");

  return {
    ...actual,
    prisma: {
      jobExecution: {
        findFirst: vi.fn(),
        update: vi.fn(),
      },
      jobConfiguration: {
        findFirst: vi.fn(),
      },
      evaluationRuleEvaluatorAssignment: {
        findFirst: vi.fn(),
      },
      evaluator: {
        findFirst: vi.fn(),
        updateMany: vi.fn(),
      },
    },
  };
});

// Mock runLLMAsJudgeEvaluation
vi.mock("../../evalService", () => ({
  runLLMAsJudgeEvaluation: vi.fn(),
}));

vi.mock("../../codeBased", () => ({
  executeCodeBasedEvaluation: vi.fn(),
}));

// Mock logger
vi.mock("@langfuse/shared/src/server", async () => {
  const actual = await vi.importActual("@langfuse/shared/src/server");
  const { extractObservationVariables } =
    await import("../../../../../../packages/shared/src/server/evals/extractObservationVariables");
  const { buildDeterministicEvalScoreIds } =
    await import("../../../../../../packages/shared/src/server/evals/evalScoreIds");
  return {
    ...actual,
    buildDeterministicEvalScoreIds,
    extractObservationVariables,
    logger: {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    },
    DEFAULT_TRACE_ENVIRONMENT: "default",
  };
});

import { prisma } from "@langfuse/shared/src/db";
import { executeCodeBasedEvaluation } from "../../codeBased";
import {
  createMockEvalExecutionDeps,
  type EvalExecutionDeps,
} from "../../evalExecutionDeps";
import { runLLMAsJudgeEvaluation } from "../../evalService";
import { createDeterministicEvalScoreId } from "../../../../../../packages/shared/src/server/evals/evalScoreIds";

const mockScoreId = createDeterministicEvalScoreId({
  jobExecutionId: "job-exec-456",
  scoreName: "test-score",
  occurrenceIndex: 0,
});

const mockEvalExecutionResult = {
  scores: [
    {
      dataType: "NUMERIC" as const,
      value: 0.5,
      name: "test-score",
      comment: "Mock eval result",
    },
  ],
  executionTraceId: "trace-123",
  metadata: {},
  evaluationContext: {
    evaluatorExecutionIsTest: false,
  },
};

describe("processObservationEval", () => {
  const projectId = "test-project-123";
  const jobExecutionId = "job-exec-456";
  const observationS3Path = "evals/test-project-123/observations/obs-789.json";

  const baseEvent = {
    projectId,
    jobExecutionId,
    observationS3Path,
  };

  const mockMigratedAssignment = (
    config: ReturnType<typeof createMockJobConfiguration>,
    prismaInstance: typeof prisma = prisma,
  ) => {
    const template = config.evalTemplate;
    if (!template) throw new Error("Test evaluator template is required");
    const rule = {
      id: config.id,
      createdAt: config.createdAt,
      updatedAt: config.updatedAt,
      projectId: config.projectId,
      name: config.scoreName,
      status: config.status,
      targetObject: config.targetObject,
      filter: config.filter,
      sampling: config.sampling,
      delay: config.delay,
      timeScope: config.timeScope,
    };
    const evaluator = {
      id: `evaluator-${config.id}`,
      createdAt: config.createdAt,
      updatedAt: config.updatedAt,
      projectId: config.projectId,
      name: config.scoreName,
      type: template.type,
      blockedAt: config.blockedAt,
      project: { orgId: "test-org-123" },
      versions: [
        {
          id: template.id,
          createdAt: template.createdAt,
          version: template.version,
          prompt: template.prompt,
          partner: template.partner,
          model: template.model,
          provider: template.provider,
          modelParams: template.modelParams,
          vars: template.vars,
          variableMapping: config.variableMapping,
          outputDefinition: template.outputDefinition,
          sourceCode: template.sourceCode,
          sourceCodeLanguage: template.sourceCodeLanguage,
        },
      ],
    };
    const assignment = {
      id: `legacy:${config.id}`,
      variableMapping: config.variableMapping,
      evaluationRule: rule,
      evaluator,
    };
    (
      prismaInstance.evaluationRuleEvaluatorAssignment.findFirst as Mock
    ).mockResolvedValue(assignment);
    return assignment;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    (
      prisma.evaluationRuleEvaluatorAssignment.findFirst as Mock
    ).mockResolvedValue(null);
    (prisma.evaluator.findFirst as Mock).mockResolvedValue(null);
    (executeCodeBasedEvaluation as Mock).mockResolvedValue(
      mockEvalExecutionResult,
    );
    (runLLMAsJudgeEvaluation as Mock).mockResolvedValue(
      mockEvalExecutionResult,
    );
  });

  it.each([
    JobExecutionStatus.CANCELLED,
    JobExecutionStatus.ERROR,
    JobExecutionStatus.COMPLETED,
  ])("skips an already terminal %s execution", async (status) => {
    (prisma.jobExecution.findFirst as Mock).mockResolvedValue(
      createMockJobExecution({
        id: jobExecutionId,
        projectId,
        status,
      }),
    );

    const outcome = await processObservationEval({
      event: baseEvent,
      executionType: EvalTemplateType.LLM_AS_JUDGE,
      deps: createMockProcessorDeps(),
    });

    expect(outcome).toBe("skipped");
    expect(runLLMAsJudgeEvaluation).not.toHaveBeenCalled();
    expect(executeCodeBasedEvaluation).not.toHaveBeenCalled();
    expect(prisma.jobExecution.update).not.toHaveBeenCalled();
  });

  describe("v2 execution resolution", () => {
    const rule = {
      id: "rule-123",
      createdAt: new Date("2026-01-01"),
      updatedAt: new Date("2026-01-02"),
      projectId,
      name: "Production quality",
      status: JobConfigState.ACTIVE,
      targetObject: "event",
      filter: [],
      sampling: 1,
      delay: 0,
      timeScope: ["NEW"],
    };
    const version = {
      id: "version-123",
      createdAt: new Date("2026-01-01"),
      version: 2,
      prompt: "Evaluate {{output}}",
      partner: null,
      model: "test-model",
      provider: "test-provider",
      modelParams: {},
      vars: ["output"],
      variableMapping: [],
      outputDefinition: { type: "NUMERIC" },
      sourceCode: null,
      sourceCodeLanguage: null,
    };
    const evaluator = {
      id: "evaluator-123",
      createdAt: new Date("2026-01-01"),
      updatedAt: new Date("2026-01-02"),
      projectId,
      name: "Quality",
      type: EvalTemplateType.LLM_AS_JUDGE,
      blockedAt: null,
      project: { orgId: "test-org-123" },
      versions: [version],
    };
    const assignment = {
      id: "assignment-123",
      variableMapping: [
        { templateVariable: "output", selectedColumnId: "output" },
      ],
      evaluationRule: rule,
      evaluator,
    };

    // The scheduler puts the evaluator identity on the queue payload; the
    // version is resolved here, not pinned at dispatch.
    const ruleEvent = {
      ...baseEvent,
      evaluatorId: evaluator.id,
      evaluationRuleId: rule.id,
    };

    const setupV2Job = () => {
      const job = createMockJobExecution({
        id: jobExecutionId,
        projectId,
        jobConfigurationId: rule.id,
        jobTemplateId: null,
        jobInputTraceId: "trace-abc",
        jobInputObservationId: "obs-xyz",
      });
      (prisma.jobExecution.findFirst as Mock).mockResolvedValue(job);
      (
        prisma.evaluationRuleEvaluatorAssignment.findFirst as Mock
      ).mockResolvedValue(assignment);
      return job;
    };

    it("resolves rule, evaluator and version through the assignment in one query", async () => {
      setupV2Job();
      const observation = createTestObservation({
        span_id: "obs-xyz",
        trace_id: "trace-abc",
        project_id: projectId,
        environment: "production",
      });
      const deps = createMockProcessorDeps({
        downloadObservationFromS3: vi
          .fn()
          .mockResolvedValue(JSON.stringify(observation)),
      });

      await processObservationEval({
        event: ruleEvent,
        executionType: EvalTemplateType.LLM_AS_JUDGE,
        deps,
      });

      expect(
        prisma.evaluationRuleEvaluatorAssignment.findFirst,
      ).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            projectId,
            evaluationRuleId: rule.id,
            evaluatorId: evaluator.id,
            evaluator: { projectId, type: "LLM_AS_JUDGE" },
          },
        }),
      );
      expect(prisma.evaluator.findFirst).not.toHaveBeenCalled();
      expect(prisma.jobConfiguration.findFirst).not.toHaveBeenCalled();
      expect(runLLMAsJudgeEvaluation).toHaveBeenCalledWith(
        expect.objectContaining({
          config: expect.objectContaining({
            id: rule.id,
            variableMapping: assignment.variableMapping,
          }),
          template: expect.objectContaining({ id: version.id }),
          executionMetadata: expect.objectContaining({
            evaluation_rule_assignment_id: assignment.id,
            evaluator_version_id: version.id,
          }),
          evaluationContext: {
            evaluatorId: evaluator.id,
            evaluationRuleId: rule.id,
            evaluatorExecutionIsTest: false,
          },
          // Pausing targets the evaluator, not the rule it ran for.
          evaluatorId: evaluator.id,
        }),
      );
    });

    it("uses the canonical mapping for code evaluators without a stored mapping", async () => {
      setupV2Job();
      (
        prisma.evaluationRuleEvaluatorAssignment.findFirst as Mock
      ).mockResolvedValue({
        ...assignment,
        variableMapping: null,
        evaluator: {
          ...evaluator,
          type: EvalTemplateType.CODE,
          versions: [
            {
              ...version,
              prompt: null,
              variableMapping: null,
              sourceCode: "return true;",
              sourceCodeLanguage: EvalTemplateSourceCodeLanguage.TYPESCRIPT,
            },
          ],
        },
      });
      const observation = createTestObservation({
        span_id: "obs-xyz",
        trace_id: "trace-abc",
        project_id: projectId,
        input: '{"question":"What is the capital of Germany?"}',
      });
      const deps = createMockProcessorDeps({
        downloadObservationFromS3: vi
          .fn()
          .mockResolvedValue(JSON.stringify(observation)),
      });

      await processObservationEval({
        event: ruleEvent,
        executionType: EvalTemplateType.CODE,
        deps,
      });

      expect(executeCodeBasedEvaluation).toHaveBeenCalledWith(
        expect.objectContaining({
          evaluatorId: evaluator.id,
          template: expect.objectContaining({ id: version.id }),
          extractedVariables: expect.arrayContaining([
            expect.objectContaining({
              var: "input",
              value: { question: "What is the capital of Germany?" },
            }),
          ]),
        }),
      );
    });

    it("cancels when the rule was disabled after scheduling", async () => {
      const job = setupV2Job();
      (
        prisma.evaluationRuleEvaluatorAssignment.findFirst as Mock
      ).mockResolvedValue({
        ...assignment,
        evaluationRule: { ...rule, status: JobConfigState.INACTIVE },
      });

      await processObservationEval({
        event: ruleEvent,
        executionType: EvalTemplateType.LLM_AS_JUDGE,
        deps: createMockProcessorDeps(),
      });

      expect(prisma.jobExecution.update).toHaveBeenCalledWith({
        where: { id: job.id, projectId },
        data: {
          status: JobExecutionStatus.CANCELLED,
          endTime: expect.any(Date),
        },
      });
      expect(runLLMAsJudgeEvaluation).not.toHaveBeenCalled();
    });

    it("cancels when the rule, evaluator or their pairing is gone", async () => {
      // A deleted rule, a deleted or detached evaluator and a type mismatch
      // all resolve to no assignment row.
      setupV2Job();
      (
        prisma.evaluationRuleEvaluatorAssignment.findFirst as Mock
      ).mockResolvedValue(null);

      await processObservationEval({
        event: ruleEvent,
        executionType: EvalTemplateType.LLM_AS_JUDGE,
        deps: createMockProcessorDeps(),
      });

      expect(prisma.jobExecution.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: JobExecutionStatus.CANCELLED,
          }),
        }),
      );
      expect(runLLMAsJudgeEvaluation).not.toHaveBeenCalled();
    });

    it.each([
      ["blocked evaluator", { ...evaluator, blockedAt: new Date() }],
      ["evaluator without versions", { ...evaluator, versions: [] }],
    ])("cancels for a %s", async (_label, resolvedEvaluator) => {
      setupV2Job();
      (
        prisma.evaluationRuleEvaluatorAssignment.findFirst as Mock
      ).mockResolvedValue({ ...assignment, evaluator: resolvedEvaluator });

      await processObservationEval({
        event: ruleEvent,
        executionType: EvalTemplateType.LLM_AS_JUDGE,
        deps: createMockProcessorDeps(),
      });

      expect(prisma.jobExecution.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: JobExecutionStatus.CANCELLED,
          }),
        }),
      );
      expect(runLLMAsJudgeEvaluation).not.toHaveBeenCalled();
    });

    it("resolves a batch-run evaluator without a rule", async () => {
      (prisma.jobExecution.findFirst as Mock).mockResolvedValue(
        createMockJobExecution({
          id: jobExecutionId,
          projectId,
          jobConfigurationId: evaluator.id,
          jobTemplateId: null,
        }),
      );
      (prisma.evaluator.findFirst as Mock).mockResolvedValue(evaluator);

      await processObservationEval({
        event: {
          ...baseEvent,
          executionMode: "MANUAL",
          evaluatorId: evaluator.id,
        },
        executionType: EvalTemplateType.LLM_AS_JUDGE,
        deps: createMockProcessorDeps(),
      });

      // No rule id on the payload means no assignment lookup, so a backfilled
      // rule that happens to reuse the evaluator id can never be picked up.
      expect(
        prisma.evaluationRuleEvaluatorAssignment.findFirst,
      ).not.toHaveBeenCalled();
      expect(runLLMAsJudgeEvaluation).toHaveBeenCalledWith(
        expect.objectContaining({
          config: expect.objectContaining({ id: evaluator.id }),
          executionMetadata: expect.objectContaining({
            evaluator_version_id: version.id,
          }),
          evaluationContext: {
            evaluatorId: evaluator.id,
            evaluationRuleId: evaluator.id,
            evaluatorExecutionIsTest: false,
          },
        }),
      );
    });

    it("uses a queue mapping override for a batch-run evaluator without a rule", async () => {
      const variableMapping = [
        { templateVariable: "output", selectedColumnId: "input" },
      ];
      (prisma.jobExecution.findFirst as Mock).mockResolvedValue(
        createMockJobExecution({
          id: jobExecutionId,
          projectId,
          jobConfigurationId: evaluator.id,
          jobTemplateId: null,
        }),
      );
      (prisma.evaluator.findFirst as Mock).mockResolvedValue(evaluator);

      await processObservationEval({
        event: {
          ...baseEvent,
          executionMode: "MANUAL",
          evaluatorId: evaluator.id,
          variableMapping,
        },
        executionType: EvalTemplateType.LLM_AS_JUDGE,
        deps: createMockProcessorDeps(),
      });

      expect(
        prisma.evaluationRuleEvaluatorAssignment.findFirst,
      ).not.toHaveBeenCalled();
      expect(runLLMAsJudgeEvaluation).toHaveBeenCalledWith(
        expect.objectContaining({
          config: expect.objectContaining({ variableMapping }),
          executionMetadata: expect.not.objectContaining({
            evaluation_rule_assignment_id: expect.anything(),
          }),
        }),
      );
    });

    it("uses an empty variable mapping when neither v2 mapping is configured", async () => {
      setupV2Job();
      (
        prisma.evaluationRuleEvaluatorAssignment.findFirst as Mock
      ).mockResolvedValue({
        ...assignment,
        variableMapping: null,
        evaluator: {
          ...evaluator,
          versions: [{ ...version, variableMapping: null }],
        },
      });

      await processObservationEval({
        event: ruleEvent,
        executionType: EvalTemplateType.LLM_AS_JUDGE,
        deps: createMockProcessorDeps(),
      });

      expect(runLLMAsJudgeEvaluation).toHaveBeenCalledWith(
        expect.objectContaining({
          config: expect.objectContaining({ variableMapping: [] }),
        }),
      );
    });

    it("resolves jobs queued before evaluator v2 through their migrated rule", async () => {
      const legacyConfig = createMockJobConfiguration({
        id: "legacy-config-123",
        projectId,
        evalTemplateId: "template-123",
      });
      (prisma.jobExecution.findFirst as Mock).mockResolvedValue(
        createMockJobExecution({
          id: jobExecutionId,
          projectId,
          jobConfigurationId: legacyConfig.id,
          // A template the configuration no longer points at: the pre-v2
          // worker resolved through the configuration, not the pinned id.
          jobTemplateId: "template-122",
        }),
      );
      (
        prisma.evaluationRuleEvaluatorAssignment.findFirst as Mock
      ).mockResolvedValue({
        ...assignment,
        evaluationRule: { ...rule, id: legacyConfig.id },
      });

      await processObservationEval({
        event: baseEvent,
        executionType: EvalTemplateType.LLM_AS_JUDGE,
        deps: createMockProcessorDeps(),
      });

      expect(
        prisma.evaluationRuleEvaluatorAssignment.findFirst,
      ).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            projectId,
            evaluationRuleId: legacyConfig.id,
          }),
        }),
      );
      expect(prisma.jobConfiguration.findFirst).not.toHaveBeenCalled();
      expect(runLLMAsJudgeEvaluation).toHaveBeenCalledWith(
        expect.objectContaining({
          evaluatorId: evaluator.id,
          config: expect.objectContaining({ id: legacyConfig.id }),
          evaluationContext: {
            evaluatorId: evaluator.id,
            evaluationRuleId: legacyConfig.id,
            evaluatorExecutionIsTest: false,
          },
        }),
      );
    });
  });

  describe("job execution lookup", () => {
    it("should return early when job execution is not found", async () => {
      (prisma.jobExecution.findFirst as Mock).mockResolvedValue(null);

      const deps = createMockProcessorDeps();

      await processObservationEval({
        event: baseEvent,
        executionType: EvalTemplateType.LLM_AS_JUDGE,
        deps,
      });

      expect(prisma.jobExecution.findFirst).toHaveBeenCalledWith({
        where: {
          id: jobExecutionId,
          projectId,
        },
      });
      expect(deps.downloadObservationFromS3).not.toHaveBeenCalled();
      expect(runLLMAsJudgeEvaluation).not.toHaveBeenCalled();
    });
  });

  describe("template type filtering", () => {
    it("should reject an incomplete template before execution", async () => {
      const job = createMockJobExecution({
        id: jobExecutionId,
        projectId,
        status: JobExecutionStatus.PENDING,
        jobConfigurationId: "config-123",
      });
      const config = createMockJobConfiguration({
        id: "config-123",
        projectId,
        evalTemplate: createMockEvalTemplate({
          type: EvalTemplateType.CODE,
          prompt: null,
          outputDefinition: null,
          sourceCode: null,
          sourceCodeLanguage: null,
        }),
      });
      (prisma.jobExecution.findFirst as Mock).mockResolvedValue(job);
      mockMigratedAssignment(config);
      const deps = createMockProcessorDeps();

      await expect(
        processObservationEval({
          event: baseEvent,
          executionType: EvalTemplateType.CODE,
          deps,
        }),
      ).rejects.toThrow("Evaluator template is incomplete for CODE execution");
      expect(deps.downloadObservationFromS3).not.toHaveBeenCalled();
      expect(executeCodeBasedEvaluation).not.toHaveBeenCalled();
    });

    it("should cancel inactive evaluators when execution mode is omitted", async () => {
      const job = createMockJobExecution({
        id: jobExecutionId,
        projectId,
        status: JobExecutionStatus.PENDING,
        jobConfigurationId: "config-123",
      });
      const config = createMockJobConfiguration({
        id: "config-123",
        projectId,
        status: JobConfigState.INACTIVE,
      });

      (prisma.jobExecution.findFirst as Mock).mockResolvedValue(job);
      mockMigratedAssignment(config);

      const deps = createMockProcessorDeps();

      await processObservationEval({
        event: baseEvent,
        executionType: EvalTemplateType.LLM_AS_JUDGE,
        deps,
      });

      expect(prisma.jobExecution.update).toHaveBeenCalledWith({
        where: {
          id: job.id,
          projectId,
        },
        data: {
          status: JobExecutionStatus.CANCELLED,
          endTime: expect.any(Date),
        },
      });
      expect(deps.downloadObservationFromS3).not.toHaveBeenCalled();
      expect(runLLMAsJudgeEvaluation).not.toHaveBeenCalled();
    });

    it("should execute inactive evaluators for manual execution", async () => {
      const job = createMockJobExecution({
        id: jobExecutionId,
        projectId,
        status: JobExecutionStatus.PENDING,
        jobConfigurationId: "config-123",
      });
      const config = createMockJobConfiguration({
        id: "config-123",
        projectId,
        status: JobConfigState.INACTIVE,
      });

      (prisma.jobExecution.findFirst as Mock).mockResolvedValue(job);
      mockMigratedAssignment(config);

      const deps = createMockProcessorDeps();

      await processObservationEval({
        event: { ...baseEvent, executionMode: "MANUAL" },
        executionType: EvalTemplateType.LLM_AS_JUDGE,
        deps,
      });

      expect(prisma.jobExecution.update).not.toHaveBeenCalled();
      expect(deps.downloadObservationFromS3).toHaveBeenCalledWith(
        observationS3Path,
      );
      expect(runLLMAsJudgeEvaluation).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId,
          jobExecutionId,
          job: expect.objectContaining({ id: jobExecutionId }),
          config: expect.objectContaining({ id: "config-123" }),
        }),
      );
    });
  });

  describe("S3 download", () => {
    it("should throw error when S3 download fails (retryable)", async () => {
      const job = createMockJobExecution({
        id: jobExecutionId,
        projectId,
        status: JobExecutionStatus.PENDING,
        jobConfigurationId: "config-123",
      });
      const config = createMockJobConfiguration({
        id: "config-123",
        projectId,
      });

      (prisma.jobExecution.findFirst as Mock).mockResolvedValue(job);
      mockMigratedAssignment(config);

      const deps = createMockProcessorDeps({
        downloadObservationFromS3: vi
          .fn<ObservationEvalProcessorDeps["downloadObservationFromS3"]>()
          .mockRejectedValue(new Error("S3 connection failed")),
      });

      // S3 connection errors should be retryable (not UnrecoverableError)
      await expect(
        processObservationEval({
          event: baseEvent,
          executionType: EvalTemplateType.LLM_AS_JUDGE,
          deps,
        }),
      ).rejects.toThrow("Failed to download observation from S3");
    });

    it("should throw UnrecoverableError when S3 data is invalid JSON", async () => {
      const job = createMockJobExecution({
        id: jobExecutionId,
        projectId,
        status: JobExecutionStatus.PENDING,
        jobConfigurationId: "config-123",
      });
      const config = createMockJobConfiguration({
        id: "config-123",
        projectId,
      });

      (prisma.jobExecution.findFirst as Mock).mockResolvedValue(job);
      mockMigratedAssignment(config);

      const deps = createMockProcessorDeps({
        downloadObservationFromS3: vi
          .fn<ObservationEvalProcessorDeps["downloadObservationFromS3"]>()
          .mockResolvedValue("not valid json {"),
      });

      // Invalid JSON is a permanent error - should be UnrecoverableError
      await expect(
        processObservationEval({
          event: baseEvent,
          executionType: EvalTemplateType.LLM_AS_JUDGE,
          deps,
        }),
      ).rejects.toThrow(UnrecoverableError);
    });

    it("should throw UnrecoverableError when S3 data fails schema validation", async () => {
      const job = createMockJobExecution({
        id: jobExecutionId,
        projectId,
        status: JobExecutionStatus.PENDING,
        jobConfigurationId: "config-123",
      });
      const config = createMockJobConfiguration({
        id: "config-123",
        projectId,
      });

      (prisma.jobExecution.findFirst as Mock).mockResolvedValue(job);
      mockMigratedAssignment(config);

      // Missing required fields - valid JSON but invalid schema
      const invalidObservation = { id: "obs-123", someField: "value" };
      const deps = createMockProcessorDeps({
        downloadObservationFromS3: vi
          .fn<ObservationEvalProcessorDeps["downloadObservationFromS3"]>()
          .mockResolvedValue(JSON.stringify(invalidObservation)),
      });

      // Schema validation failures are permanent - should be UnrecoverableError
      await expect(
        processObservationEval({
          event: baseEvent,
          executionType: EvalTemplateType.LLM_AS_JUDGE,
          deps,
        }),
      ).rejects.toThrow(UnrecoverableError);
    });
  });

  describe("successful execution", () => {
    it("should call runLLMAsJudgeEvaluation with correct parameters", async () => {
      const job = createMockJobExecution({
        id: jobExecutionId,
        projectId,
        status: JobExecutionStatus.PENDING,
        jobConfigurationId: "config-123",
        jobInputTraceId: "trace-abc",
        jobInputObservationId: "obs-xyz",
      });
      const template = createMockEvalTemplate({
        id: "template-456",
        projectId,
        prompt: "Evaluate: {{output}}",
      });
      const config = createMockJobConfiguration({
        id: "config-123",
        projectId,
        evalTemplateId: "template-456",
        variableMapping: [
          { templateVariable: "output", selectedColumnId: "output" },
        ],
        evalTemplate: template,
      });
      const observation = createTestObservation({
        span_id: "obs-xyz",
        project_id: projectId,
        trace_id: "trace-abc",
        experiment_id: "experiment-123",
        environment: "production",
        output: '{"response": "test output"}',
      });

      (prisma.jobExecution.findFirst as Mock).mockResolvedValue(job);
      mockMigratedAssignment(config);

      const deps = createMockProcessorDeps({
        downloadObservationFromS3: vi
          .fn()
          .mockResolvedValue(JSON.stringify(observation)),
      });

      await processObservationEval({
        event: baseEvent,
        executionType: EvalTemplateType.LLM_AS_JUDGE,
        deps,
      });

      expect(
        prisma.evaluationRuleEvaluatorAssignment.findFirst,
      ).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            evaluationRuleId: config.id,
            evaluator: {
              projectId,
              type: EvalTemplateType.LLM_AS_JUDGE,
            },
          }),
        }),
      );
      expect(runLLMAsJudgeEvaluation).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId,
          organizationId: "test-org-123",
          jobExecutionId,
          job: expect.objectContaining({ id: jobExecutionId }),
          config: expect.objectContaining({ id: "config-123" }),
          template: expect.objectContaining({ id: "template-456" }),
          extractedVariables: expect.arrayContaining([
            expect.objectContaining({
              var: "output",
              value: { response: "test output" },
            }),
          ]),
          hasExperimentContext: true,
        }),
      );
    });

    it("should complete eval execution with the executor result", async () => {
      const job = createMockJobExecution({
        id: jobExecutionId,
        projectId,
        status: JobExecutionStatus.PENDING,
        jobConfigurationId: "config-123",
        jobInputTraceId: "trace-abc",
        jobInputObservationId: "obs-xyz",
      });
      const template = createMockEvalTemplate({
        id: "template-456",
        projectId,
        prompt: "Evaluate: {{output}}",
      });
      const config = createMockJobConfiguration({
        id: "config-123",
        projectId,
        evalTemplateId: "template-456",
        variableMapping: [
          { templateVariable: "output", selectedColumnId: "output" },
        ],
        evalTemplate: template,
      });
      const observation = createTestObservation({
        span_id: "obs-xyz",
        project_id: projectId,
        trace_id: "trace-abc",
        environment: "production",
        output: '{"response": "test output"}',
      });

      (prisma.jobExecution.findFirst as Mock).mockResolvedValue(job);
      mockMigratedAssignment(config);

      const uploadScore = vi
        .fn<EvalExecutionDeps["uploadScore"]>()
        .mockResolvedValue(undefined);
      const enqueueScoreIngestion = vi
        .fn<EvalExecutionDeps["enqueueScoreIngestion"]>()
        .mockResolvedValue(undefined);
      const updateJobExecution = vi
        .fn<EvalExecutionDeps["updateJobExecution"]>()
        .mockResolvedValue(undefined);
      const deps = createMockProcessorDeps({
        downloadObservationFromS3: vi
          .fn()
          .mockResolvedValue(JSON.stringify(observation)),
        evalExecutionDeps: createMockEvalExecutionDeps({
          uploadScore,
          enqueueScoreIngestion,
          updateJobExecution,
        }),
      });

      await processObservationEval({
        event: baseEvent,
        executionType: EvalTemplateType.LLM_AS_JUDGE,
        deps,
      });

      expect(uploadScore).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId,
          scoreId: mockScoreId,
          event: expect.objectContaining({
            body: expect.objectContaining({
              environment: "production",
            }),
          }),
        }),
      );
      expect(enqueueScoreIngestion).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId,
          scoreId: mockScoreId,
        }),
      );
      expect(updateJobExecution).toHaveBeenCalledWith({
        id: jobExecutionId,
        projectId,
        data: expect.objectContaining({
          status: JobExecutionStatus.COMPLETED,
          jobOutputScoreId: mockScoreId,
          executionTraceId: mockEvalExecutionResult.executionTraceId,
        }),
      });
    });

    it("should call the code executor for code templates", async () => {
      const job = createMockJobExecution({
        id: jobExecutionId,
        projectId,
        status: JobExecutionStatus.PENDING,
        jobConfigurationId: "config-123",
        jobInputTraceId: "trace-abc",
        jobInputObservationId: "obs-xyz",
      });
      const template = createMockEvalTemplate({
        id: "template-456",
        projectId,
        type: EvalTemplateType.CODE,
        prompt: null,
        outputDefinition: null,
        sourceCode: "def evaluate(): pass",
        sourceCodeLanguage: EvalTemplateSourceCodeLanguage.PYTHON,
      });
      const config = createMockJobConfiguration({
        id: "config-123",
        projectId,
        evalTemplateId: "template-456",
        variableMapping: [
          { templateVariable: "output", selectedColumnId: "output" },
        ],
        evalTemplate: template,
      });
      const observation = createTestObservation({
        span_id: "obs-xyz",
        project_id: projectId,
        trace_id: "trace-abc",
        environment: "production",
        output: '{"response": "test output"}',
      });

      (prisma.jobExecution.findFirst as Mock).mockResolvedValue(job);
      mockMigratedAssignment(config);

      const deps = createMockProcessorDeps({
        downloadObservationFromS3: vi
          .fn()
          .mockResolvedValue(JSON.stringify(observation)),
      });

      await processObservationEval({
        event: baseEvent,
        executionType: EvalTemplateType.CODE,
        deps,
      });

      expect(executeCodeBasedEvaluation).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId,
          organizationId: "test-org-123",
          jobExecutionId,
          template: expect.objectContaining({
            id: "template-456",
            type: EvalTemplateType.CODE,
          }),
          extractedVariables: expect.arrayContaining([
            expect.objectContaining({
              var: "output",
              value: { response: "test output" },
            }),
          ]),
        }),
      );
      expect(runLLMAsJudgeEvaluation).not.toHaveBeenCalled();
    });

    it("should use default environment for persisted scores when observation environment is null", async () => {
      const job = createMockJobExecution({
        id: jobExecutionId,
        projectId,
        status: JobExecutionStatus.PENDING,
        jobConfigurationId: "config-123",
      });
      const config = createMockJobConfiguration({
        id: "config-123",
        projectId,
        variableMapping: [],
      });
      const observation = createTestObservation({
        project_id: projectId,
        environment: undefined as unknown as string,
      });

      (prisma.jobExecution.findFirst as Mock).mockResolvedValue(job);
      mockMigratedAssignment(config);

      const uploadScore = vi
        .fn<EvalExecutionDeps["uploadScore"]>()
        .mockResolvedValue(undefined);
      const deps = createMockProcessorDeps({
        downloadObservationFromS3: vi
          .fn()
          .mockResolvedValue(JSON.stringify(observation)),
        evalExecutionDeps: createMockEvalExecutionDeps({
          uploadScore,
        }),
      });

      await processObservationEval({
        event: baseEvent,
        executionType: EvalTemplateType.LLM_AS_JUDGE,
        deps,
      });

      expect(uploadScore).toHaveBeenCalledWith(
        expect.objectContaining({
          event: expect.objectContaining({
            body: expect.objectContaining({
              environment: "default",
            }),
          }),
        }),
      );
    });

    it("should extract multiple variables from observation", async () => {
      const job = createMockJobExecution({
        id: jobExecutionId,
        projectId,
        status: JobExecutionStatus.PENDING,
        jobConfigurationId: "config-123",
      });
      const config = createMockJobConfiguration({
        id: "config-123",
        projectId,
        variableMapping: [
          { templateVariable: "input", selectedColumnId: "input" },
          { templateVariable: "output", selectedColumnId: "output" },
        ],
      });
      const observation = createTestObservation({
        project_id: projectId,
        input: '{"prompt": "Hello"}',
        output: '{"response": "World"}',
      });

      (prisma.jobExecution.findFirst as Mock).mockResolvedValue(job);
      mockMigratedAssignment(config);

      const deps = createMockProcessorDeps({
        downloadObservationFromS3: vi
          .fn()
          .mockResolvedValue(JSON.stringify(observation)),
      });

      await processObservationEval({
        event: baseEvent,
        executionType: EvalTemplateType.LLM_AS_JUDGE,
        deps,
      });

      expect(runLLMAsJudgeEvaluation).toHaveBeenCalledWith(
        expect.objectContaining({
          extractedVariables: expect.arrayContaining([
            expect.objectContaining({
              var: "input",
              value: { prompt: "Hello" },
            }),
            expect.objectContaining({
              var: "output",
              value: { response: "World" },
            }),
          ]),
        }),
      );
    });
  });

  describe("default dependencies", () => {
    it("should use default deps when none provided", async () => {
      // This test verifies the code path where deps are not provided
      // It will fail due to missing S3 config, but proves the default deps path is exercised
      const job = createMockJobExecution({
        id: jobExecutionId,
        projectId,
        status: JobExecutionStatus.PENDING,
        jobConfigurationId: "config-123",
      });
      const config = createMockJobConfiguration({
        id: "config-123",
        projectId,
      });

      (prisma.jobExecution.findFirst as Mock).mockResolvedValue(job);
      mockMigratedAssignment(config);

      // Without injected deps, it will try to use real S3 which should fail
      await expect(
        processObservationEval({
          event: baseEvent,
          executionType: EvalTemplateType.LLM_AS_JUDGE,
        }),
      ).rejects.toThrow();
    });
  });

  describe("internal target loop safeguard", () => {
    const setupExecutableJob = (environment: string) => {
      const job = createMockJobExecution({
        id: jobExecutionId,
        projectId,
        status: JobExecutionStatus.PENDING,
        jobConfigurationId: "config-123",
        jobInputTraceId: "trace-abc",
        jobInputObservationId: "obs-xyz",
      });
      const template = createMockEvalTemplate({
        id: "template-456",
        projectId,
        prompt: "Evaluate: {{output}}",
      });
      const config = createMockJobConfiguration({
        id: "config-123",
        projectId,
        evalTemplateId: "template-456",
        variableMapping: [
          { templateVariable: "output", selectedColumnId: "output" },
        ],
        evalTemplate: template,
      });
      const observation = createTestObservation({
        span_id: "obs-xyz",
        project_id: projectId,
        trace_id: "trace-abc",
        environment,
        output: '{"response": "test output"}',
      });

      (prisma.jobExecution.findFirst as Mock).mockResolvedValue(job);
      mockMigratedAssignment(config);

      return createMockProcessorDeps({
        downloadObservationFromS3: vi
          .fn()
          .mockResolvedValue(JSON.stringify(observation)),
      });
    };

    it("cancels jobs targeting internal observations instead of executing (eval-on-eval loop guard)", async () => {
      const deps = setupExecutableJob("langfuse-llm-as-a-judge");

      await processObservationEval({
        event: baseEvent,
        executionType: EvalTemplateType.LLM_AS_JUDGE,
        deps,
      });

      expect(runLLMAsJudgeEvaluation).not.toHaveBeenCalled();
      expect(executeCodeBasedEvaluation).not.toHaveBeenCalled();
      expect(prisma.jobExecution.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: JobExecutionStatus.CANCELLED,
          }),
        }),
      );
    });

    it("executes evals on sanctioned prompt-experiment targets", async () => {
      const deps = setupExecutableJob("langfuse-prompt-experiment");

      await processObservationEval({
        event: baseEvent,
        executionType: EvalTemplateType.LLM_AS_JUDGE,
        deps,
      });

      expect(runLLMAsJudgeEvaluation).toHaveBeenCalledTimes(1);
    });
  });

  describe("AH field evaluator Lambda integration", () => {
    let originalEnv: NodeJS.ProcessEnv;
    const evaluatorJsonFor = (field: string) =>
      JSON.stringify({
        category: "Submission Identity and Contact",
        overall_verdict: "incorrect",
        fields: [
          {
            field,
            workato_value: "123",
            original_pdf_value: "124",
            verdict: "incorrect",
            review_fail_reason: "Different source value",
            pdf_page_question: "Page 2",
            was_blank: false,
          },
        ],
        overall_reason: "total=1, correct=0, needs_review=0, incorrect=1",
      });

    beforeEach(() => {
      originalEnv = { ...process.env };
      delete process.env.AH_FIELD_EVALUATOR_ID;
      delete process.env.AH_FIELD_EVALUATOR_NAME;
      delete process.env.AH_COVERAGE_FIELD_EVALUATOR_ID;
      delete process.env.AH_COVERAGE_FIELD_EVALUATOR_NAME;
      delete process.env.AH_OPERATIONS_FIELD_EVALUATOR_ID;
      delete process.env.AH_OPERATIONS_FIELD_EVALUATOR_NAME;
      delete process.env.AH_FIELD_SCORE_LAMBDA_FUNCTION_NAME;
      lambdaSendMock.mockReset();
      publicationFiles.clear();
      lambdaSendMock.mockImplementation(async ({ input }) => {
        const payload = JSON.parse(Buffer.from(input.Payload).toString("utf8"));
        const result = JSON.parse(payload.evaluator_json);
        return {
          StatusCode: 200,
          Payload: Buffer.from(
            JSON.stringify({
              statusCode: 200,
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                mode: "write",
                publication_id: payload.publication_id,
                score_timestamp: payload.score_timestamp,
                evaluated_field_count: result.fields.length,
                created_scores: result.fields.map(
                  ({ field }: { field: string }) => ({
                    field,
                    field_review_http_status: 200,
                  }),
                ),
                created_dashboard_counts: [
                  "correct",
                  "needs_review",
                  "incorrect",
                ].map((verdict) => ({
                  verdict,
                  count: result.fields.filter(
                    (field: { verdict: string }) => field.verdict === verdict,
                  ).length,
                  dashboard_http_status: 200,
                })),
                created_dashboard_quality_score: { dashboard_http_status: 200 },
              }),
            }),
          ),
        };
      });
    });

    afterEach(() => {
      process.env = originalEnv;
    });

    const setupLambdaEval = async (
      evaluatorName: string,
      scoreComment?: string | null,
    ) => {
      const { env: workerEnv } = await import("../../../../env");
      for (const key of [
        "AH_FIELD_EVALUATOR_ID",
        "AH_FIELD_EVALUATOR_NAME",
        "AH_COVERAGE_FIELD_EVALUATOR_ID",
        "AH_COVERAGE_FIELD_EVALUATOR_NAME",
        "AH_OPERATIONS_FIELD_EVALUATOR_ID",
        "AH_OPERATIONS_FIELD_EVALUATOR_NAME",
        "AH_FIELD_SCORE_LAMBDA_FUNCTION_NAME",
      ] as const) {
        const value = process.env[key];
        if (value === undefined) delete workerEnv[key];
        else workerEnv[key] = value;
      }
      const [
        { processObservationEval: processEval },
        { prisma: processorPrisma },
        { runLLMAsJudgeEvaluation: runEvaluation },
      ] = await Promise.all([
        import("../observationEvalProcessor"),
        import("@langfuse/shared/src/db"),
        import("../../evalService"),
      ]);

      const template = createMockEvalTemplate({
        id: "evaluator-ah-fields-123",
        projectId,
        name: evaluatorName,
      });
      const config = createMockJobConfiguration({
        id: "ah-fields-123",
        projectId,
        scoreName: evaluatorName,
        evalTemplateId: template.id,
        evalTemplate: template,
      });
      const job = createMockJobExecution({
        id: jobExecutionId,
        projectId,
        status: JobExecutionStatus.PENDING,
        jobConfigurationId: config.id,
        jobInputTraceId: "trace-abc",
        jobInputObservationId: "obs-xyz",
      });
      const observation = createTestObservation({
        span_id: "obs-xyz",
        project_id: projectId,
        trace_id: "trace-abc",
        environment: "default",
      });

      (processorPrisma.jobExecution.findFirst as Mock).mockResolvedValue(job);
      mockMigratedAssignment(config, processorPrisma);
      (runEvaluation as Mock).mockResolvedValue({
        ...mockEvalExecutionResult,
        scores: mockEvalExecutionResult.scores.map((score) => ({
          ...score,
          dataType: "CATEGORICAL",
          value: "incorrect",
          comment:
            scoreComment === undefined
              ? evaluatorJsonFor("policy_number")
              : scoreComment,
        })),
      });

      const deps = createMockProcessorDeps({
        downloadObservationFromS3: vi
          .fn()
          .mockResolvedValue(JSON.stringify(observation)),
      });
      const { createAhFieldPublisher } = await import("../ahFieldPublisher");
      deps.ahFieldPublisher = createAhFieldPublisher();

      return { processEval, deps };
    };

    const invokeAndReadCommand = async (
      processEval: typeof processObservationEval,
      deps: ReturnType<typeof createMockProcessorDeps>,
    ) => {
      await processEval({
        event: baseEvent,
        executionType: EvalTemplateType.LLM_AS_JUDGE,
        deps,
      });

      const command = lambdaSendMock.mock.calls[0]?.[0] as {
        input: {
          FunctionName: string;
          InvocationType: string;
          Payload: Uint8Array;
        };
      };

      return {
        command: command?.input,
        payload: command?.input.Payload
          ? JSON.parse(Buffer.from(command.input.Payload).toString("utf8"))
          : undefined,
      };
    };

    it("invokes Lambda once for a configured evaluator ID match", async () => {
      process.env.AH_FIELD_EVALUATOR_ID = "evaluator-ah-fields-123";
      process.env.AH_FIELD_SCORE_LAMBDA_FUNCTION_NAME =
        "allied-health-field-score-exploder-dev";
      const evaluatorJson = evaluatorJsonFor("patient_name");
      const { processEval, deps } = await setupLambdaEval(
        "AH Field Accuracy - Submission Identity & Contact",
        evaluatorJson,
      );

      const { command, payload } = await invokeAndReadCommand(
        processEval,
        deps,
      );

      expect(lambdaSendMock).toHaveBeenCalledTimes(1);
      expect(command).toMatchObject({
        FunctionName: "allied-health-field-score-exploder-dev",
        InvocationType: "RequestResponse",
      });
      expect(payload).toEqual({
        publication_id: expect.any(String),
        score_timestamp: expect.any(String),
        trace_id: "trace-abc",
        observation_id: "obs-xyz",
        environment: "default",
        evaluator_score_name:
          "AH Field Accuracy - Submission Identity & Contact",
        write_scores: true,
        write_dashboard_scores_only: false,
        render_html: false,
        field_category: "identity_contact",
        evaluator_json: evaluatorJson,
      });
    });

    it("routes a coverage evaluator by ID and sends its category with the JSON", async () => {
      process.env.AH_COVERAGE_FIELD_EVALUATOR_ID = "evaluator-ah-fields-123";
      process.env.AH_COVERAGE_FIELD_EVALUATOR_NAME = "Different coverage name";
      process.env.AH_OPERATIONS_FIELD_EVALUATOR_ID = "evaluator-ah-fields-123";
      process.env.AH_FIELD_SCORE_LAMBDA_FUNCTION_NAME =
        "allied-health-field-score-exploder-dev";
      const evaluatorJson = evaluatorJsonFor("claim_status");
      const { processEval, deps } = await setupLambdaEval(
        "AH Coverage Claims Evaluator",
        evaluatorJson,
      );

      const { payload } = await invokeAndReadCommand(processEval, deps);

      expect(lambdaSendMock).toHaveBeenCalledTimes(1);
      expect(payload).toEqual({
        publication_id: expect.any(String),
        score_timestamp: expect.any(String),
        trace_id: "trace-abc",
        observation_id: "obs-xyz",
        environment: "default",
        evaluator_score_name: "AH Coverage Claims Evaluator",
        write_scores: true,
        write_dashboard_scores_only: false,
        render_html: false,
        evaluator_json: evaluatorJson,
        field_category: "coverage_claims_documents",
      });
    });

    it("routes an operations evaluator by configured name", async () => {
      process.env.AH_OPERATIONS_FIELD_EVALUATOR_NAME =
        "AH Operations Class Staffing Evaluator";
      process.env.AH_FIELD_SCORE_LAMBDA_FUNCTION_NAME =
        "allied-health-field-score-exploder-dev";
      const evaluatorJson = evaluatorJsonFor("staffing_level");
      const { processEval, deps } = await setupLambdaEval(
        "AH Operations Class Staffing Evaluator",
        evaluatorJson,
      );

      const { payload } = await invokeAndReadCommand(processEval, deps);

      expect(lambdaSendMock).toHaveBeenCalledTimes(1);
      expect(payload).toEqual({
        publication_id: expect.any(String),
        score_timestamp: expect.any(String),
        trace_id: "trace-abc",
        observation_id: "obs-xyz",
        environment: "default",
        evaluator_score_name: "AH Operations Class Staffing Evaluator",
        write_scores: true,
        write_dashboard_scores_only: false,
        render_html: false,
        evaluator_json: evaluatorJson,
        field_category: "operations_class_staffing",
      });
    });

    it("continues to other routes when the Identity evaluator ID mismatches", async () => {
      process.env.AH_FIELD_EVALUATOR_ID = "different-identity-id";
      process.env.AH_FIELD_EVALUATOR_NAME =
        "AH Field Accuracy - Submission Identity & Contact";
      process.env.AH_COVERAGE_FIELD_EVALUATOR_ID = "evaluator-ah-fields-123";
      process.env.AH_COVERAGE_FIELD_EVALUATOR_NAME = "Different coverage name";
      process.env.AH_FIELD_SCORE_LAMBDA_FUNCTION_NAME =
        "allied-health-field-score-exploder-dev";
      const evaluatorJson = evaluatorJsonFor("claim_id");
      const { processEval, deps } = await setupLambdaEval(
        "AH Field Accuracy - Submission Identity & Contact",
        evaluatorJson,
      );

      const { payload } = await invokeAndReadCommand(processEval, deps);

      expect(lambdaSendMock).toHaveBeenCalledTimes(1);
      expect(payload).toMatchObject({
        evaluator_json: evaluatorJson,
        field_category: "coverage_claims_documents",
      });
    });

    it.each([
      { description: "invalid JSON", scoreComment: "not-json" },
      {
        description: "a JSON object without a fields array",
        scoreComment: JSON.stringify({ result: "no fields" }),
      },
      { description: "a missing score comment", scoreComment: null },
    ])(
      "does not invoke the Coverage route for $description",
      async ({ scoreComment }) => {
        process.env.AH_COVERAGE_FIELD_EVALUATOR_ID = "evaluator-ah-fields-123";
        process.env.AH_FIELD_SCORE_LAMBDA_FUNCTION_NAME =
          "allied-health-field-score-exploder-dev";
        const { processEval, deps } = await setupLambdaEval(
          "AH Coverage Claims Evaluator",
          scoreComment,
        );

        await expect(
          processEval({
            event: baseEvent,
            executionType: EvalTemplateType.LLM_AS_JUDGE,
            deps,
          }),
        ).rejects.toThrow();

        expect(lambdaSendMock).not.toHaveBeenCalled();
        expect(publicationFiles.size).toBe(2);
      },
    );

    it("retains and reports Operations results without a valid fields array", async () => {
      process.env.AH_OPERATIONS_FIELD_EVALUATOR_ID = "evaluator-ah-fields-123";
      process.env.AH_FIELD_SCORE_LAMBDA_FUNCTION_NAME =
        "allied-health-field-score-exploder-dev";
      const { processEval, deps } = await setupLambdaEval(
        "AH Operations Class Staffing Evaluator",
        JSON.stringify({ result: "no fields" }),
      );

      await expect(
        processEval({
          event: baseEvent,
          executionType: EvalTemplateType.LLM_AS_JUDGE,
          deps,
        }),
      ).rejects.toThrow();

      expect(lambdaSendMock).not.toHaveBeenCalled();
      expect(publicationFiles.size).toBe(2);
    });

    it("keeps Identity ID precedence over its configured name", async () => {
      process.env.AH_FIELD_EVALUATOR_ID = "different-identity-id";
      process.env.AH_FIELD_EVALUATOR_NAME =
        "AH Field Accuracy - Submission Identity & Contact";
      process.env.AH_FIELD_SCORE_LAMBDA_FUNCTION_NAME =
        "allied-health-field-score-exploder-dev";
      const { processEval, deps } = await setupLambdaEval(
        "AH Field Accuracy - Submission Identity & Contact",
        JSON.stringify({ fields: [] }),
      );

      await processEval({
        event: baseEvent,
        executionType: EvalTemplateType.LLM_AS_JUDGE,
        deps,
      });

      expect(lambdaSendMock).not.toHaveBeenCalled();
    });

    it("rejects placeholder comments instead of invoking without evaluator_json", async () => {
      process.env.AH_FIELD_EVALUATOR_ID = "evaluator-ah-fields-123";
      process.env.AH_FIELD_SCORE_LAMBDA_FUNCTION_NAME =
        "allied-health-field-score-exploder-dev";
      const { processEval, deps } = await setupLambdaEval(
        "AH Field Accuracy - Submission Identity & Contact",
        "placeholder",
      );

      await expect(invokeAndReadCommand(processEval, deps)).rejects.toThrow(
        "placeholder",
      );
      expect(lambdaSendMock).not.toHaveBeenCalled();
    });

    it("uses the configured evaluator name only when no ID is configured", async () => {
      process.env.AH_FIELD_EVALUATOR_NAME = "AH Field-Level Evaluator";
      process.env.AH_FIELD_SCORE_LAMBDA_FUNCTION_NAME =
        "allied-health-field-score-exploder-dev";
      const { processEval, deps } = await setupLambdaEval(
        "AH Field-Level Evaluator",
      );

      await processEval({
        event: baseEvent,
        executionType: EvalTemplateType.LLM_AS_JUDGE,
        deps,
      });

      expect(lambdaSendMock).toHaveBeenCalledTimes(1);
    });

    it("does not invoke when a configured ID mismatches, even if the name matches", async () => {
      process.env.AH_FIELD_EVALUATOR_ID = "another-evaluator-id";
      process.env.AH_FIELD_EVALUATOR_NAME = "AH Field-Level Evaluator";
      process.env.AH_FIELD_SCORE_LAMBDA_FUNCTION_NAME =
        "allied-health-field-score-exploder-dev";
      const { processEval, deps } = await setupLambdaEval(
        "AH Field-Level Evaluator",
      );

      await processEval({
        event: baseEvent,
        executionType: EvalTemplateType.LLM_AS_JUDGE,
        deps,
      });

      expect(lambdaSendMock).not.toHaveBeenCalled();
    });

    it("retains the result for retry when the Lambda function name is missing", async () => {
      process.env.AH_FIELD_EVALUATOR_ID = "evaluator-ah-fields-123";
      const { processEval, deps } = await setupLambdaEval(
        "AH Field-Level Evaluator",
      );

      await expect(
        processEval({
          event: baseEvent,
          executionType: EvalTemplateType.LLM_AS_JUDGE,
          deps,
        }),
      ).rejects.toThrow("not configured");

      expect(lambdaSendMock).not.toHaveBeenCalled();
      expect(publicationFiles.size).toBe(2);
    });

    it("does not invoke when neither evaluator ID nor name is configured", async () => {
      process.env.AH_FIELD_SCORE_LAMBDA_FUNCTION_NAME =
        "allied-health-field-score-exploder-dev";
      const { processEval, deps } = await setupLambdaEval(
        "AH Field-Level Evaluator",
      );

      await processEval({
        event: baseEvent,
        executionType: EvalTemplateType.LLM_AS_JUDGE,
        deps,
      });

      expect(lambdaSendMock).not.toHaveBeenCalled();
    });

    it("surfaces a rejected Lambda send while retaining the completed result", async () => {
      process.env.AH_FIELD_EVALUATOR_ID = "evaluator-ah-fields-123";
      process.env.AH_FIELD_SCORE_LAMBDA_FUNCTION_NAME =
        "allied-health-field-score-exploder-dev";
      lambdaSendMock.mockRejectedValue(new Error("Lambda invoke failed"));
      const { processEval, deps } = await setupLambdaEval(
        "AH Field-Level Evaluator",
      );

      await expect(
        processEval({
          event: baseEvent,
          executionType: EvalTemplateType.LLM_AS_JUDGE,
          deps,
        }),
      ).rejects.toThrow("Lambda invoke failed");
      expect(publicationFiles.size).toBe(2);
    });

    it("does not start the model when the initial attempt save fails", async () => {
      process.env.AH_FIELD_EVALUATOR_ID = "evaluator-ah-fields-123";
      process.env.AH_FIELD_SCORE_LAMBDA_FUNCTION_NAME = "exploder-test";
      const { processEval, deps } = await setupLambdaEval(
        "AH Field Accuracy - Submission Identity & Contact",
      );
      vi.spyOn(deps.ahFieldPublisher!, "saveAttempt").mockRejectedValueOnce(
        new Error("storage unavailable"),
      );
      await expect(invokeAndReadCommand(processEval, deps)).rejects.toThrow(
        "storage unavailable",
      );
      expect(runLLMAsJudgeEvaluation).not.toHaveBeenCalled();
      expect(lambdaSendMock).not.toHaveBeenCalled();
    });

    it("recovers a started execution after uncertain result persistence without another model call", async () => {
      process.env.AH_FIELD_EVALUATOR_ID = "evaluator-ah-fields-123";
      process.env.AH_FIELD_SCORE_LAMBDA_FUNCTION_NAME = "exploder-test";
      const { processEval, deps } = await setupLambdaEval(
        "AH Field Accuracy - Submission Identity & Contact",
      );
      vi.spyOn(deps.ahFieldPublisher!, "save").mockRejectedValueOnce(
        new Error("uncertain result save"),
      );
      await expect(invokeAndReadCommand(processEval, deps)).rejects.toThrow(
        "uncertain result save",
      );
      const result = await vi.mocked(runLLMAsJudgeEvaluation).mock.results[0]
        .value;
      vi.spyOn(deps.ahFieldPublisher!, "recover").mockResolvedValue(result);
      const retainedAttempt = [...publicationFiles.values()][0] as {
        publication_id: string;
        score_timestamp: string;
      };
      const { payload } = await invokeAndReadCommand(processEval, deps);
      expect(payload.publication_id).toBe(retainedAttempt.publication_id);
      expect(payload.score_timestamp).toBe(retainedAttempt.score_timestamp);
      expect(runLLMAsJudgeEvaluation).toHaveBeenCalledTimes(1);
    });

    it("requires reconciliation when a started execution cannot be recovered", async () => {
      process.env.AH_FIELD_EVALUATOR_ID = "evaluator-ah-fields-123";
      process.env.AH_FIELD_SCORE_LAMBDA_FUNCTION_NAME = "exploder-test";
      const { processEval, deps } = await setupLambdaEval(
        "AH Field Accuracy - Submission Identity & Contact",
      );
      vi.spyOn(deps.ahFieldPublisher!, "save").mockRejectedValueOnce(
        new Error("uncertain result save"),
      );
      await expect(invokeAndReadCommand(processEval, deps)).rejects.toThrow();
      vi.spyOn(deps.ahFieldPublisher!, "recover").mockResolvedValue(null);
      await expect(invokeAndReadCommand(processEval, deps)).rejects.toThrow(
        "reconciliation required",
      );
      expect(runLLMAsJudgeEvaluation).toHaveBeenCalledTimes(1);
      expect(lambdaSendMock).not.toHaveBeenCalled();
    });

    it("preserves known provider errors and their retry context", async () => {
      process.env.AH_FIELD_EVALUATOR_ID = "evaluator-ah-fields-123";
      process.env.AH_FIELD_SCORE_LAMBDA_FUNCTION_NAME = "exploder-test";
      const { processEval, deps } = await setupLambdaEval(
        "AH Field Accuracy - Submission Identity & Contact",
      );
      const error = new Error("API key not valid");
      vi.mocked(runLLMAsJudgeEvaluation).mockRejectedValueOnce(error);
      await expect(invokeAndReadCommand(processEval, deps)).rejects.toBe(error);
      const attempt = [...publicationFiles.values()][0] as {
        phase: string;
        publication_id: string;
        score_timestamp: string;
      };
      expect(attempt.phase).toBe("provider_failed");
      const { payload } = await invokeAndReadCommand(processEval, deps);
      expect(payload.publication_id).toBe(attempt.publication_id);
      expect(payload.score_timestamp).toBe(attempt.score_timestamp);
    });
  });
});
