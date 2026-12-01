import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AiSummaryReview } from "./ai-summary-review";

const { useQuery } = vi.hoisted(() => ({ useQuery: vi.fn() }));

vi.mock("@/src/utils/api", () => ({
  api: { scores: { aiSummaryReview: { useQuery } } },
}));

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const savedReview = {
  score: 0,
  timestamp: "2026-11-23T12:00:00Z",
  reasoning: "First paragraph.\n\nFull second paragraph, without shortening.",
  durationMs: null,
  estimatedCostUsd: null,
};

describe("AiSummaryReview", () => {
  it("keeps the score, date and full reasoning in one card without absent metrics", () => {
    useQuery.mockReturnValue({ data: savedReview, isLoading: false });
    const { container } = render(
      <AiSummaryReview projectId="project-1" traceId="trace-1" />,
    );

    expect(container.querySelectorAll(".rounded-lg")).toHaveLength(1);
    expect(container.textContent).toContain(savedReview.reasoning);
    expect(screen.getByText("0")).toBeTruthy();
    expect(screen.getByText(/^Evaluated /)).toBeTruthy();
    expect(screen.queryByText("Evaluator reasoning")).toBeNull();
    expect(screen.queryByText("Not recorded")).toBeNull();
    expect(container.querySelectorAll("svg")).toHaveLength(0);
  });

  it("preserves zero duration and cost and a literal saved placeholder comment", () => {
    useQuery.mockReturnValue({
      data: {
        ...savedReview,
        reasoning: "placeholder",
        durationMs: 0,
        estimatedCostUsd: 0,
      },
      isLoading: false,
    });
    const { container } = render(
      <AiSummaryReview projectId="project-1" traceId="trace-1" />,
    );

    expect(screen.getByText("0.00s")).toBeTruthy();
    expect(container.querySelectorAll("svg")).toHaveLength(2);
    expect(screen.getByText("placeholder")).toBeTruthy();
  });

  it.each([
    { isLoading: true, expected: /Loading AI summary review/ },
    { error: { message: "Unavailable" }, expected: /Unable to load/ },
    { data: null, expected: /No AI Summary Quality evaluator score/ },
  ])("preserves the query state: $expected", ({ expected, ...query }) => {
    useQuery.mockReturnValue(query);
    render(<AiSummaryReview projectId="project-1" traceId="trace-1" />);

    expect(screen.getByText(expected)).toBeTruthy();
  });
});
