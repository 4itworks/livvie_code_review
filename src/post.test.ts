import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@actions/core");
vi.mock("./suggestion.js");
vi.mock("./diff.js");

import {
  formatCommentBody,
  buildReviewBody,
  shouldRetryWithoutInline,
  calculateStartLine,
  postReview,
  isSelfApprovalError,
} from "./post.js";
import { isSuggestionBalanced } from "./suggestion.js";
import { isLineInDiff } from "./diff.js";
import type { ReviewFinding, ConsolidatedReview, DiffFile, PerspectiveSummary } from "./types.js";

function makeFinding(overrides: Partial<ReviewFinding> = {}): ReviewFinding {
  return {
    id: "test-finding-id",
    severity: "medium",
    confidence: "high",
    file: "lib/main.dart",
    line: 10,
    description: "A null check is missing before accessing the value",
    suggestion: null,
    suggestionStartLine: null,
    perspective: "security",
    foundBy: ["security"],
    ...overrides,
  };
}

function makeConsolidated(overrides: Partial<ConsolidatedReview> = {}): ConsolidatedReview {
  return {
    summary: "All good",
    findings: [],
    perspectiveSummaries: [],
    unreviewedFiles: [],
    stats: {
      totalFindings: 0,
      high: 0,
      medium: 0,
      low: 0,
      totalBatches: 1,
      totalPerspectives: 1,
      totalLLMCalls: 1,
      successfulLLMCalls: 1,
      failedBatches: 0,
    },
    ...overrides,
  };
}

function makeDiffFile(filename: string, overrides: Partial<DiffFile> = {}): DiffFile {
  return {
    filename,
    patch: "@@ -1,5 +1,6 @@\n context\n+new line",
    additions: 1,
    deletions: 0,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(isSuggestionBalanced).mockReturnValue(true);
  vi.mocked(isLineInDiff).mockReturnValue(true);
});

describe("calculateStartLine", () => {
  it("returns undefined for single-line suggestions", () => {
    const finding = makeFinding({
      line: 10,
      suggestion: "const value = null;",
    });
    expect(calculateStartLine(finding)).toBeUndefined();
  });

  it("computes correct range for multi-line suggestions", () => {
    const finding = makeFinding({
      line: 10,
      suggestion: "line1\nline2\nline3",
    });
    expect(calculateStartLine(finding)).toBe(8);
  });

  it("returns undefined when startLine < 1", () => {
    const finding = makeFinding({
      line: 2,
      suggestion: "line1\nline2\nline3",
    });
    expect(calculateStartLine(finding)).toBeUndefined();
  });

  it("returns undefined when finding has no suggestion", () => {
    const finding = makeFinding({ line: 10, suggestion: null });
    expect(calculateStartLine(finding)).toBeUndefined();
  });
});

describe("shouldRetryWithoutInline", () => {
  it("returns true for 422 with position/line details", () => {
    const error = {
      status: 422,
      response: {
        data: { message: "position is not in the diff" },
      },
    };
    expect(shouldRetryWithoutInline(error)).toBe(true);
  });

  it("returns false for non-422 errors", () => {
    const error = {
      status: 500,
      response: { data: { message: "Internal server error" } },
    };
    expect(shouldRetryWithoutInline(error)).toBe(false);
  });

  it("returns false for 422 without diff-related details", () => {
    const error = {
      status: 422,
      response: {
        data: { message: "Validation failed" },
      },
    };
    expect(shouldRetryWithoutInline(error)).toBe(false);
  });

  it("returns true for 422 with line keyword in message", () => {
    const error = {
      status: 422,
      message: "line not found in diff",
    };
    expect(shouldRetryWithoutInline(error)).toBe(true);
  });

  it("returns true for 422 with side keyword", () => {
    const error = {
      status: 422,
      response: {
        data: { message: "invalid side parameter" },
      },
    };
    expect(shouldRetryWithoutInline(error)).toBe(true);
  });
});

describe("formatCommentBody", () => {
  it("renders perspective name from perspectiveNameMap", () => {
    const finding = makeFinding({ foundBy: ["security"] });
    const nameMap = new Map([["security", "Security Expert"]]);
    const body = formatCommentBody(finding, nameMap);
    expect(body).toContain("Found by: **Security Expert**");
  });

  it("falls back to perspectiveId when name not in map", () => {
    const finding = makeFinding({ foundBy: ["unknown-id"] });
    const nameMap = new Map<string, string>();
    const body = formatCommentBody(finding, nameMap);
    expect(body).toContain("Found by: **unknown-id**");
  });

  it("renders multi-perspective attribution (foundBy with 2+ ids)", () => {
    const finding = makeFinding({
      foundBy: ["security", "performance"],
    });
    const nameMap = new Map([
      ["security", "Security Expert"],
      ["performance", "Performance Guru"],
    ]);
    const body = formatCommentBody(finding, nameMap);
    expect(body).toContain("Found by: Security Expert, Performance Guru");
    expect(body).not.toContain("**Security Expert, Performance Guru**");
  });

  it("renders severity badge and confidence icon", () => {
    const finding = makeFinding({
      id: "finding-xyz",
      severity: "high",
      confidence: "low",
    });
    const nameMap = new Map([["security", "Security Expert"]]);
    const body = formatCommentBody(finding, nameMap);
    expect(body).toContain("🔴");
    expect(body).toContain("❓");
    expect(body).toContain("HIGH");
    expect(body).toContain("<!-- livvie:finding-id:finding-xyz -->");
  });

  it("renders suggestion as suggestion code block when balanced", () => {
    const finding = makeFinding({
      suggestion: "const safe = value ?? fallback;",
    });
    vi.mocked(isSuggestionBalanced).mockReturnValue(true);
    const nameMap = new Map([["security", "Security Expert"]]);
    const body = formatCommentBody(finding, nameMap);
    expect(body).toContain("```suggestion");
    expect(body).toContain("const safe = value ?? fallback;");
  });

  it("renders suggestion as plain code block when unbalanced", () => {
    const finding = makeFinding({
      suggestion: "const obj = {",
    });
    vi.mocked(isSuggestionBalanced).mockReturnValue(false);
    const nameMap = new Map([["security", "Security Expert"]]);
    const body = formatCommentBody(finding, nameMap);
    expect(body).toContain("```\nconst obj = {");
    expect(body).not.toContain("```suggestion");
  });
});

describe("buildReviewBody", () => {
  it("contains Agent Breakdown table with perspective names", () => {
    const perspectiveSummaries: PerspectiveSummary[] = [
      {
        perspectiveId: "security",
        perspectiveName: "Security Expert",
        findingCount: 2,
        highCount: 1,
        mediumCount: 1,
        lowCount: 0,
        summary: "Found issues",
      },
      {
        perspectiveId: "performance",
        perspectiveName: "Performance Guru",
        findingCount: 1,
        highCount: 0,
        mediumCount: 0,
        lowCount: 1,
        summary: "Minor issues",
      },
    ];
    const consolidated = makeConsolidated({
      perspectiveSummaries,
      stats: {
        totalFindings: 3,
        high: 1,
        medium: 1,
        low: 1,
        totalBatches: 1,
        totalPerspectives: 2,
        totalLLMCalls: 2,
        successfulLLMCalls: 2,
        failedBatches: 0,
      },
    });
    const nameMap = new Map([
      ["security", "Security Expert"],
      ["performance", "Performance Guru"],
    ]);
    const body = buildReviewBody(consolidated, new Set(), nameMap);
    expect(body).toContain("### 🏷️ Agent Breakdown");
    expect(body).toContain("Security Expert");
    expect(body).toContain("Performance Guru");
    expect(body).toContain("| Perspective | High | Medium | Low | Total |");
  });

  it("contains severity stats", () => {
    const consolidated = makeConsolidated({
      stats: {
        totalFindings: 2,
        high: 1,
        medium: 1,
        low: 0,
        totalBatches: 1,
        totalPerspectives: 1,
        totalLLMCalls: 1,
        successfulLLMCalls: 1,
        failedBatches: 0,
      },
    });
    const nameMap = new Map([["security", "Security Expert"]]);
    const body = buildReviewBody(consolidated, new Set(), nameMap);
    expect(body).toContain("🔴 **1 High**");
    expect(body).toContain("🟡 **1 Medium**");
    expect(body).not.toContain("Low");
  });

  it("shows no issues message when no findings", () => {
    const consolidated = makeConsolidated();
    const nameMap = new Map<string, string>();
    const body = buildReviewBody(consolidated, new Set(), nameMap);
    expect(body).toContain("✅ **No issues found**");
  });

  it("includes reply instructions when respectAuthorReplies is true and findings exist", () => {
    const consolidated = makeConsolidated({
      findings: [makeFinding()],
      stats: { ...makeConsolidated().stats, totalFindings: 1 },
    });
    const nameMap = new Map<string, string>();
    const body = buildReviewBody(consolidated, new Set([makeFinding()]), nameMap, true, 0);
    expect(body).toContain("Disagree with a finding?");
    expect(body).toContain("Resolve conversation");
  });

  it("shows dismissed findings count", () => {
    const consolidated = makeConsolidated({
      findings: [makeFinding()],
      stats: { ...makeConsolidated().stats, totalFindings: 1 },
    });
    const nameMap = new Map<string, string>();
    const body = buildReviewBody(consolidated, new Set([makeFinding()]), nameMap, true, 2);
    expect(body).toContain("2 findings were dismissed");
  });
});

describe("postReview", () => {
  function makeOctokit() {
    return {
      rest: {
        pulls: {
          createReview: vi.fn().mockResolvedValue({ data: { id: 42 } }),
          listReviews: vi.fn().mockResolvedValue({ data: [] }),
          dismissReview: vi.fn(),
          listCommentsForReview: vi.fn().mockResolvedValue({ data: [] }),
          deleteReviewComment: vi.fn(),
          updateReview: vi.fn(),
        },
      },
      paginate: vi.fn().mockResolvedValue([]),
    } as unknown as import("@octokit/rest").Octokit;
  }

  it("posts review and returns reviewId", async () => {
    const octokit = makeOctokit();
    const finding = makeFinding({ severity: "low", foundBy: ["generalist"] });
    const consolidated = makeConsolidated({
      findings: [finding],
      stats: {
        totalFindings: 1,
        high: 0,
        medium: 0,
        low: 1,
        totalBatches: 1,
        totalPerspectives: 1,
        totalLLMCalls: 1,
        successfulLLMCalls: 1,
        failedBatches: 0,
      },
    });
    const files = [makeDiffFile("lib/main.dart")];
    const nameMap = new Map([["generalist", "General Reviewer"]]);

    const reviewId = await postReview(
      octokit,
      "owner",
      "repo",
      1,
      consolidated,
      files,
      new Set(["high"]),
      10,
      nameMap,
    );

    expect(reviewId).toBe(42);
    expect(
      (octokit as unknown as { rest: { pulls: { createReview: ReturnType<typeof vi.fn> } } }).rest
        .pulls.createReview,
    ).toHaveBeenCalledWith(
      expect.objectContaining({
        owner: "owner",
        repo: "repo",
        pull_number: 1,
        event: "APPROVE",
      }),
    );
  });

  it("requests changes when findings match a severity in requestChangesOn", async () => {
    const octokit = makeOctokit();
    const finding = makeFinding({ severity: "high", foundBy: ["security"] });
    const consolidated = makeConsolidated({
      findings: [finding],
    });
    const files = [makeDiffFile("lib/main.dart")];
    const nameMap = new Map([["security", "Security Expert"]]);

    await postReview(
      octokit,
      "owner",
      "repo",
      1,
      consolidated,
      files,
      new Set(["high"]),
      10,
      nameMap,
    );

    expect(
      (octokit as unknown as { rest: { pulls: { createReview: ReturnType<typeof vi.fn> } } }).rest
        .pulls.createReview,
    ).toHaveBeenCalledWith(expect.objectContaining({ event: "REQUEST_CHANGES" }));
  });

  it("approves when findings do not match requestChangesOn severities", async () => {
    const octokit = makeOctokit();
    const finding = makeFinding({ severity: "low", foundBy: ["generalist"] });
    const consolidated = makeConsolidated({
      findings: [finding],
      stats: {
        totalFindings: 1,
        high: 0,
        medium: 0,
        low: 1,
        totalBatches: 1,
        totalPerspectives: 1,
        totalLLMCalls: 1,
        successfulLLMCalls: 1,
        failedBatches: 0,
      },
    });
    const files = [makeDiffFile("lib/main.dart")];
    const nameMap = new Map([["generalist", "General Reviewer"]]);

    await postReview(
      octokit,
      "owner",
      "repo",
      1,
      consolidated,
      files,
      new Set(["high"]),
      10,
      nameMap,
    );

    expect(
      (octokit as unknown as { rest: { pulls: { createReview: ReturnType<typeof vi.fn> } } }).rest
        .pulls.createReview,
    ).toHaveBeenCalledWith(expect.objectContaining({ event: "APPROVE" }));
  });

  it("approves when no findings even if requestChangesOn contains severities", async () => {
    const octokit = makeOctokit();
    const consolidated = makeConsolidated();
    const files = [makeDiffFile("lib/main.dart")];
    const nameMap = new Map<string, string>();

    await postReview(
      octokit,
      "owner",
      "repo",
      1,
      consolidated,
      files,
      new Set(["low", "medium", "high"]),
      10,
      nameMap,
    );

    expect(
      (octokit as unknown as { rest: { pulls: { createReview: ReturnType<typeof vi.fn> } } }).rest
        .pulls.createReview,
    ).toHaveBeenCalledWith(expect.objectContaining({ event: "APPROVE" }));
  });
});

describe("postReview submit-as (self-authored PRs)", () => {
  function makeOctokit() {
    return {
      rest: {
        pulls: {
          createReview: vi.fn().mockResolvedValue({ data: { id: 42 } }),
          listReviews: vi.fn().mockResolvedValue({ data: [] }),
          dismissReview: vi.fn(),
          listCommentsForReview: vi.fn().mockResolvedValue({ data: [] }),
          deleteReviewComment: vi.fn(),
          updateReview: vi.fn(),
        },
      },
      paginate: vi.fn().mockResolvedValue([]),
    } as unknown as import("@octokit/rest").Octokit;
  }

  function makeHighSeverityConsolidated(): ConsolidatedReview {
    const finding = makeFinding({ severity: "high", foundBy: ["security"] });
    return makeConsolidated({
      findings: [finding],
      stats: {
        totalFindings: 1,
        high: 1,
        medium: 0,
        low: 0,
        totalBatches: 1,
        totalPerspectives: 1,
        totalLLMCalls: 1,
        successfulLLMCalls: 1,
        failedBatches: 0,
      },
    });
  }

  it("auto + self-authored downgrades APPROVE to COMMENT (GitHub 422 otherwise)", async () => {
    const octokit = makeOctokit();

    await postReview(
      octokit,
      "owner",
      "repo",
      1,
      makeHighSeverityConsolidated(),
      [makeDiffFile("lib/main.dart")],
      new Set<string>(),
      10,
      new Map<string, string>(),
      false,
      0,
      { submitAs: "auto", selfAuthored: true },
    );

    expect(
      (octokit as unknown as { rest: { pulls: { createReview: ReturnType<typeof vi.fn> } } }).rest
        .pulls.createReview,
    ).toHaveBeenCalledWith(expect.objectContaining({ event: "COMMENT" }));
  });

  it("auto + self-authored downgrades REQUEST_CHANGES to COMMENT too", async () => {
    const octokit = makeOctokit();

    await postReview(
      octokit,
      "owner",
      "repo",
      1,
      makeHighSeverityConsolidated(),
      [makeDiffFile("lib/main.dart")],
      new Set(["high"]),
      10,
      new Map<string, string>(),
      false,
      0,
      { submitAs: "auto", selfAuthored: true },
    );

    expect(
      (octokit as unknown as { rest: { pulls: { createReview: ReturnType<typeof vi.fn> } } }).rest
        .pulls.createReview,
    ).toHaveBeenCalledWith(expect.objectContaining({ event: "COMMENT" }));
  });

  it("auto + not self-authored keeps normal behavior (REQUEST_CHANGES on high)", async () => {
    const octokit = makeOctokit();

    await postReview(
      octokit,
      "owner",
      "repo",
      1,
      makeHighSeverityConsolidated(),
      [makeDiffFile("lib/main.dart")],
      new Set(["high"]),
      10,
      new Map<string, string>(),
      false,
      0,
      { submitAs: "auto", selfAuthored: false },
    );

    expect(
      (octokit as unknown as { rest: { pulls: { createReview: ReturnType<typeof vi.fn> } } }).rest
        .pulls.createReview,
    ).toHaveBeenCalledWith(expect.objectContaining({ event: "REQUEST_CHANGES" }));
  });

  it("comment forces COMMENT regardless of findings or authorship", async () => {
    const octokit = makeOctokit();

    await postReview(
      octokit,
      "owner",
      "repo",
      1,
      makeHighSeverityConsolidated(),
      [makeDiffFile("lib/main.dart")],
      new Set(["high"]),
      10,
      new Map<string, string>(),
      false,
      0,
      { submitAs: "comment" },
    );

    expect(
      (octokit as unknown as { rest: { pulls: { createReview: ReturnType<typeof vi.fn> } } }).rest
        .pulls.createReview,
    ).toHaveBeenCalledWith(expect.objectContaining({ event: "COMMENT" }));
  });

  it("no options keeps legacy behavior (APPROVE)", async () => {
    const octokit = makeOctokit();

    await postReview(
      octokit,
      "owner",
      "repo",
      1,
      makeHighSeverityConsolidated(),
      [makeDiffFile("lib/main.dart")],
      new Set<string>(),
      10,
      new Map<string, string>(),
    );

    expect(
      (octokit as unknown as { rest: { pulls: { createReview: ReturnType<typeof vi.fn> } } }).rest
        .pulls.createReview,
    ).toHaveBeenCalledWith(expect.objectContaining({ event: "APPROVE" }));
  });
});

describe("isSelfApprovalError", () => {
  const selfError = (message: string) => Object.assign(new Error(message), { status: 422 });

  it("detects the approve variant from the error message", () => {
    expect(isSelfApprovalError(selfError("Review Can not approve your own pull request"))).toBe(
      true,
    );
  });

  it("detects the request-changes variant", () => {
    expect(isSelfApprovalError(selfError("Can not request changes on your own pull request"))).toBe(
      true,
    );
  });

  it("detects it from response.data (real Octokit RequestError shape)", () => {
    const error = Object.assign(new Error("Unprocessable Entity"), {
      status: 422,
      response: {
        data: {
          message: "Unprocessable Entity",
          errors: ["Can not approve your own pull request"],
        },
      },
    });
    expect(isSelfApprovalError(error)).toBe(true);
  });

  it("is not triggered by inline-position 422s or non-422 errors", () => {
    expect(isSelfApprovalError(selfError("position is not part of the diff"))).toBe(false);
    expect(isSelfApprovalError(new Error("own pull request"))).toBe(false);
    expect(isSelfApprovalError(undefined)).toBe(false);
  });
});

describe("postReview self-approval recovery and note", () => {
  function makeOctokit() {
    return {
      rest: {
        pulls: {
          createReview: vi.fn().mockResolvedValue({ data: { id: 42 } }),
          listReviews: vi.fn().mockResolvedValue({ data: [] }),
          dismissReview: vi.fn(),
          listCommentsForReview: vi.fn().mockResolvedValue({ data: [] }),
          deleteReviewComment: vi.fn(),
          updateReview: vi.fn(),
        },
      },
      paginate: vi.fn().mockResolvedValue([]),
    } as unknown as import("@octokit/rest").Octokit;
  }
  const createReviewOf = (o: unknown) =>
    (o as { rest: { pulls: { createReview: ReturnType<typeof vi.fn> } } }).rest.pulls.createReview;
  const selfError = () =>
    Object.assign(new Error("Review Can not approve your own pull request"), { status: 422 });

  async function run(
    octokit: import("@octokit/rest").Octokit,
    options?: Parameters<typeof postReview>[11],
  ) {
    return postReview(
      octokit,
      "owner",
      "repo",
      1,
      makeConsolidated({ findings: [makeFinding()] }),
      [makeDiffFile("lib/main.dart")],
      new Set(["high"]),
      10,
      new Map<string, string>(),
      false,
      0,
      options,
    );
  }

  it("adds the identity note only when the downgrade is caused by authorship", async () => {
    const auto = makeOctokit();
    await run(auto, { submitAs: "auto", selfAuthored: true });
    expect(createReviewOf(auto).mock.calls[0][0].body).toContain("same identity");

    const forced = makeOctokit();
    await run(forced, { submitAs: "comment", selfAuthored: true });
    expect(createReviewOf(forced).mock.calls[0][0].body).not.toContain("same identity");
  });

  it("retries as COMMENT (with the note) when detection missed and GitHub returns 422", async () => {
    const octokit = makeOctokit();
    createReviewOf(octokit).mockRejectedValueOnce(selfError());

    const id = await run(octokit, { submitAs: "auto", selfAuthored: false });

    const calls = createReviewOf(octokit).mock.calls;
    expect(id).toBe(42);
    expect(calls).toHaveLength(2);
    expect(calls[0][0].event).toBe("APPROVE");
    expect(calls[1][0].event).toBe("COMMENT");
    expect(calls[1][0].body).toContain("same identity");
    expect(calls[1][0].comments).toHaveLength(1);
  });

  it("recovers even if the inline-fallback chain runs first on the self-approval 422", async () => {
    const octokit = makeOctokit();
    // Error text also matches the inline regex ("line"), so the inline fallback chain is entered.
    const ambiguous = Object.assign(new Error("Can not approve your own pull request (inline)"), {
      status: 422,
    });
    createReviewOf(octokit)
      .mockRejectedValueOnce(ambiguous)
      .mockRejectedValueOnce(ambiguous)
      .mockRejectedValueOnce(ambiguous)
      .mockResolvedValue({ data: { id: 7 } });

    const id = await run(octokit);

    expect(id).toBe(7);
    const last = createReviewOf(octokit).mock.calls.at(-1)![0];
    expect(last.event).toBe("COMMENT");
  });

  it("does not retry when submit-as is approve (legacy behavior surfaces the error)", async () => {
    const octokit = makeOctokit();
    createReviewOf(octokit).mockRejectedValue(selfError());

    await expect(run(octokit, { submitAs: "approve" })).rejects.toThrow("own pull request");
    expect(createReviewOf(octokit)).toHaveBeenCalledTimes(1);
  });

  it("does not retry when the review is already a COMMENT", async () => {
    const octokit = makeOctokit();
    createReviewOf(octokit).mockRejectedValue(selfError());

    await expect(run(octokit, { submitAs: "comment" })).rejects.toThrow("own pull request");
    expect(createReviewOf(octokit)).toHaveBeenCalledTimes(1);
  });

  it("does not retry on unrelated failures", async () => {
    const octokit = makeOctokit();
    createReviewOf(octokit).mockRejectedValue(new Error("network down"));

    await expect(run(octokit)).rejects.toThrow("network down");
    expect(createReviewOf(octokit)).toHaveBeenCalledTimes(1);
  });
});
