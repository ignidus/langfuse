import type { ReactNode } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import FieldReviewPage from "@/src/pages/project/[projectId]/field-review";

const { useQuery } = vi.hoisted(() => ({ useQuery: vi.fn() }));

vi.mock("next/router", () => ({
  useRouter: () => ({ query: { projectId: "project-1", traceId: "trace-1" } }),
}));
vi.mock("@/src/utils/api", () => ({
  api: { scores: { decisionQualityReview: { useQuery } } },
}));
vi.mock("@/src/components/layouts/page", () => ({
  default: ({ children }: { children: ReactNode }) => <main>{children}</main>,
}));
vi.mock("@/src/components/table/use-cases/ai-summary-review", () => ({
  AiSummaryReview: () => <div data-testid="summary" />,
}));
vi.mock("@/src/components/table/use-cases/field-review", () => ({
  FieldReviewTable: () => <div data-testid="fields" />,
}));

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

describe("Field Review Decision Quality", () => {
  it("renders the full resolved reasoning verbatim", () => {
    const reasoning = "First paragraph.\n\nFull saved evaluator reasoning.";
    useQuery.mockReturnValue({
      data: {
        verdict: "incorrect",
        reasoning,
        timestamp: "2026-12-01T10:00:00Z",
        durationMs: null,
        estimatedCostUsd: null,
      },
      isLoading: false,
      isError: false,
    });
    render(<FieldReviewPage />);

    const verdict = screen.getByText("incorrect");
    expect(verdict.parentElement?.textContent).toContain(reasoning);
    expect(screen.getByText(/^Evaluated /)).toBeTruthy();
    expect(verdict.parentElement?.querySelectorAll("svg")).toHaveLength(0);
    expect(useQuery).toHaveBeenCalledWith(
      { projectId: "project-1", traceId: "trace-1" },
      { enabled: true },
    );
  });

  it.each([null, "", "placeholder"])(
    "keeps the saved verdict and reports unavailable reasoning for %j",
    (reasoning) => {
      useQuery.mockReturnValue({
        data: {
          verdict: "incorrect",
          reasoning,
          timestamp: "2026-12-01T10:00:00Z",
          durationMs: null,
          estimatedCostUsd: null,
        },
      });
      render(<FieldReviewPage />);

      expect(screen.getByText("incorrect")).toBeTruthy();
      expect(
        screen.getByText("Reasoning was not saved for this evaluation"),
      ).toBeTruthy();
      expect(screen.queryByText("placeholder")).toBeNull();
    },
  );

  it.each([
    ["missing_output", "Reasoning was not saved for this evaluation"],
    [
      "identity_mismatch",
      "Reasoning unavailable: execution does not match this evaluation.",
    ],
    ["test_execution", "Reasoning unavailable: linked execution is a test."],
    [
      "unsupported_output",
      "Reasoning unavailable: execution output format is unsupported.",
    ],
    ["read_error", "Reasoning unavailable: execution could not be read."],
    [
      "missing_execution",
      "Reasoning unavailable: linked execution was not found.",
    ],
    ["missing_link", "Reasoning unavailable: no linked execution."],
  ])("renders the %s recovery status", (reasoningStatus, message) => {
    useQuery.mockReturnValue({
      data: {
        verdict: "incorrect",
        reasoning: null,
        reasoningStatus,
        timestamp: "2026-12-01T10:00:00Z",
        durationMs: null,
        estimatedCostUsd: null,
      },
    });
    render(<FieldReviewPage />);
    expect(screen.getByText(message)).toBeTruthy();
  });

  it.each([
    {
      durationMs: 2500,
      estimatedCostUsd: 0.012345,
      duration: "2.50s",
      cost: "$0.012345",
    },
    { durationMs: 0, estimatedCostUsd: 0, duration: "0.00s", cost: "$0.00" },
  ])("shows recorded runtime and model cost, including zeros", (metrics) => {
    useQuery.mockReturnValue({
      data: {
        verdict: "incorrect",
        reasoning: "Saved reasoning.",
        timestamp: "2026-12-01T10:00:00Z",
        ...metrics,
      },
    });
    render(<FieldReviewPage />);

    expect(screen.getByText(metrics.duration)).toBeTruthy();
    expect(screen.getByText(metrics.cost)).toBeTruthy();
  });

  it.each([
    { isLoading: true, expected: /Loading decision quality/ },
    { isError: true, expected: /Could not load the decision quality score/ },
    { data: null, expected: "Not evaluated" },
  ])("preserves the query state: $expected", ({ expected, ...query }) => {
    useQuery.mockReturnValue(query);
    render(<FieldReviewPage />);

    expect(screen.getByText(expected)).toBeTruthy();
  });
});
