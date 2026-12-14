import { describe, it, expect, beforeEach, vi } from "vitest";

const mockQueryClickhouse = vi.hoisted(() => vi.fn());

vi.mock("./clickhouse", () => ({
  queryClickhouse: mockQueryClickhouse,
  queryClickhouseStream: vi.fn(),
  queryClickhouseExecRaw: vi.fn(),
  commandClickhouse: vi.fn(),
  upsertClickhouse: vi.fn(),
  parseClickhouseUTCDateTimeFormat: vi.fn(),
  clickhouseCompliantRandomCharacters: vi.fn(() => "x"),
  BLOB_EXPORT_PARQUET_CLICKHOUSE_SETTINGS: {},
}));

// Break the query-options -> server-barrel import cycle that otherwise fails
// module initialization when the graph is entered from this repository file.
vi.mock("../queries/clickhouse-sql/query-options", () => ({
  shouldSkipObservationsFinal: vi.fn().mockResolvedValue(false),
}));

import {
  getScoresForTraces,
  getScoresForSessions,
  getScoresForExperiments,
  getScoresUiTable,
} from "../index";
import { clickhouseCompliantRandomCharacters } from "./clickhouse";

const PAGINATION_CLAUSE = "limit {limit: Int32} offset {offset: Int32}";

describe("score repository pagination", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockQueryClickhouse.mockResolvedValue([]);
  });

  const cases = [
    {
      name: "getScoresForTraces",
      run: () =>
        getScoresForTraces({
          projectId: "proj-1",
          traceIds: ["t-1"],
          limit: 50,
          offset: 0,
        }),
    },
    {
      name: "getScoresForSessions",
      run: () =>
        getScoresForSessions({
          projectId: "proj-1",
          sessionIds: ["s-1"],
          limit: 50,
          offset: 0,
        }),
    },
    {
      name: "getScoresForExperiments",
      run: () =>
        getScoresForExperiments({
          projectId: "proj-1",
          runIds: ["r-1"],
          limit: 50,
          offset: 0,
        }),
    },
  ];

  it.each(cases)(
    "$name applies LIMIT/OFFSET when offset is 0",
    async ({ run }) => {
      await run();

      const { query } = mockQueryClickhouse.mock.calls[0][0];
      expect(query).toContain(PAGINATION_CLAUSE);
    },
  );

  it("omits LIMIT/OFFSET when limit and offset are undefined", async () => {
    await getScoresForTraces({ projectId: "proj-1", traceIds: ["t-1"] });

    const { query } = mockQueryClickhouse.mock.calls[0][0];
    expect(query).not.toContain(PAGINATION_CLAUSE);
  });
});

describe("Field Review score query", () => {
  it("scopes the prefix and trace filters and converts stored field score metadata", async () => {
    let counter = 0;
    vi.mocked(clickhouseCompliantRandomCharacters).mockImplementation(
      () => `test${counter++}`,
    );
    mockQueryClickhouse.mockResolvedValueOnce([
      {
        id: "field-1",
        project_id: "project-1",
        trace_id: "trace-1",
        name: "ah_field_policy_number",
        environment: "default",
        data_type: "CATEGORICAL",
        string_value: "needs-review",
        value: 0,
        source: "API",
        comment: "Saved field reason",
        metadata: {
          field_category: "coverage_claims_documents",
          workato_value: "123",
        },
        timestamp: "2026-12-01 10:00:00.000",
      },
    ]);

    const scores = await getScoresUiTable({
      projectId: "project-1",
      filter: [
        {
          column: "name",
          type: "string",
          operator: "starts with",
          value: "ah_field_",
        },
        { column: "traceId", type: "string", operator: "=", value: "trace-1" },
      ],
      orderBy: { column: "timestamp", order: "DESC" },
      limit: 10000,
      offset: 0,
      excludeMetadata: false,
      includeHasMetadataFlag: false,
    });

    const { query, params } = mockQueryClickhouse.mock.calls.at(-1)![0];
    expect(query).toContain("s.project_id = {projectId: String}");
    expect(query).toMatch(/startsWith\(s\.name, \{stringFilter\w+: String\}\)/);
    expect(query).toMatch(/s\.trace_id = \{stringFilter\w+: String\}/);
    expect(params).toMatchObject({ projectId: "project-1" });
    expect(Object.values(params)).toEqual(
      expect.arrayContaining(["ah_field_", "trace-1"]),
    );
    expect(scores).toMatchObject([
      {
        id: "field-1",
        projectId: "project-1",
        traceId: "trace-1",
        name: "ah_field_policy_number",
        stringValue: "needs-review",
        comment: "Saved field reason",
        metadata: {
          field_category: "coverage_claims_documents",
          workato_value: 123,
        },
      },
    ]);
  });
});
