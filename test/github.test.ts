import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  getLatestSemverTag,
  getCommitsBetween,
  getMergedPRsInCommits,
  getReleaseContext,
  type Octokit,
  type PR,
} from "../src/github.js";
import { BumpType } from "../src/version.js";

// ---------------------------------------------------------------------------
// Helpers to build minimal Octokit mock shapes
// ---------------------------------------------------------------------------

function makePR(
  overrides: Partial<{
    number: number;
    title: string;
    html_url: string;
    merged_at: string | null;
    merge_commit_sha: string | null;
    user: { login: string } | null;
    labels: { name: string }[];
  }> = {}
) {
  return {
    number: overrides.number ?? 1,
    title: overrides.title ?? "Fix bug",
    html_url: overrides.html_url ?? "https://github.com/owner/repo/pull/1",
    merged_at:
      "merged_at" in overrides ? overrides.merged_at : "2024-02-01T00:00:00Z",
    merge_commit_sha:
      "merge_commit_sha" in overrides
        ? overrides.merge_commit_sha
        : `merge-${overrides.number ?? 1}`,
    user: overrides.user !== undefined ? overrides.user : { login: "alice" },
    labels: overrides.labels ?? [],
  };
}

function makeTag(name: string, sha = `sha-${name}`) {
  return { name, commit: { sha } };
}

/** The set of merge commits for the given PR numbers. */
function mergeCommits(...numbers: number[]) {
  return new Set(numbers.map((n) => `merge-${n}`));
}

function makeClient(overrides: {
  listTags?: object[];
  /** Commit SHAs returned for a tag...head comparison. */
  compareCommits?: string[];
  /** Commit SHAs returned when listing everything reachable from head. */
  listCommits?: string[];
  listPulls?: object[];
}): Octokit {
  const asCommits = (shas: string[] = []) => shas.map((sha) => ({ sha }));

  const paginate = vi.fn((endpoint: unknown) => {
    if (endpoint === "repos.listTags")
      return Promise.resolve(overrides.listTags ?? []);
    if (endpoint === "repos.listCommits")
      return Promise.resolve(asCommits(overrides.listCommits));
    if (endpoint === "pulls.list")
      return Promise.resolve(overrides.listPulls ?? []);
    return Promise.resolve([]);
  });

  const compare = vi.fn(
    ({ page, per_page }: { page: number; per_page: number }) => {
      const shas = overrides.compareCommits ?? [];
      const onPage = shas.slice((page - 1) * per_page, page * per_page);
      return Promise.resolve({ data: { commits: asCommits(onPage) } });
    }
  );

  return {
    paginate,
    rest: {
      repos: {
        listTags: "repos.listTags",
        listCommits: "repos.listCommits",
        compareCommitsWithBasehead: compare,
      },
      pulls: { list: "pulls.list" },
    },
  } as unknown as Octokit;
}

/** The parameters of the first comparison request. */
function compareParams(client: Octokit) {
  return vi.mocked(client.rest.repos.compareCommitsWithBasehead).mock
    .calls[0]?.[0];
}

/** The parameters of the first paginate call made to `endpoint`. */
function paramsFor(client: Octokit, endpoint: string) {
  const call = (client.paginate as unknown as ReturnType<typeof vi.fn>).mock
    .calls;
  return call.find(([called]: unknown[]) => called === endpoint)?.[1];
}

// ---------------------------------------------------------------------------
// getLatestSemverTag
// ---------------------------------------------------------------------------

describe("getLatestSemverTag", () => {
  it("returns null when there are no tags", async () => {
    const client = makeClient({ listTags: [] });
    expect(await getLatestSemverTag(client, "owner", "repo")).toBeNull();
  });

  it("returns the single valid semver tag", async () => {
    const client = makeClient({ listTags: [makeTag("v1.2.3")] });
    expect(await getLatestSemverTag(client, "owner", "repo")).toEqual({
      name: "v1.2.3",
      sha: "sha-v1.2.3",
    });
  });

  it("returns the highest semver tag", async () => {
    const client = makeClient({
      listTags: [makeTag("v1.0.0"), makeTag("v1.2.3"), makeTag("v1.1.0")],
    });
    expect(await getLatestSemverTag(client, "owner", "repo")).toEqual({
      name: "v1.2.3",
      sha: "sha-v1.2.3",
    });
  });

  it("ignores non-semver tags", async () => {
    const client = makeClient({
      listTags: [makeTag("latest"), makeTag("v1.0.0"), makeTag("release")],
    });
    expect(await getLatestSemverTag(client, "owner", "repo")).toEqual({
      name: "v1.0.0",
      sha: "sha-v1.0.0",
    });
  });

  it("returns null when all tags are non-semver", async () => {
    const client = makeClient({
      listTags: [makeTag("latest"), makeTag("stable")],
    });
    expect(await getLatestSemverTag(client, "owner", "repo")).toBeNull();
  });

  it("handles tags without v prefix", async () => {
    const client = makeClient({
      listTags: [makeTag("1.0.0"), makeTag("2.0.0")],
    });
    expect(await getLatestSemverTag(client, "owner", "repo")).toMatchObject({
      name: "2.0.0",
    });
  });

  it("finds the highest semver even when a lower version appears first", async () => {
    // Simulates tags returned in commit-date order (not semver order),
    // confirming the full scan is required.
    const client = makeClient({
      listTags: [makeTag("v1.9.0"), makeTag("v2.0.0"), makeTag("v0.1.0")],
    });
    expect(await getLatestSemverTag(client, "owner", "repo")).toMatchObject({
      name: "v2.0.0",
    });
  });
});

// ---------------------------------------------------------------------------
// getCommitsBetween
// ---------------------------------------------------------------------------

describe("getCommitsBetween", () => {
  it("compares base to head", async () => {
    const client = makeClient({ compareCommits: ["a", "b"] });
    const commits = await getCommitsBetween(
      client,
      "owner",
      "repo",
      "base-sha",
      "head-sha"
    );
    expect(commits).toEqual(new Set(["a", "b"]));
    expect(compareParams(client)).toMatchObject({
      basehead: "base-sha...head-sha",
    });
  });

  it("reads every page of a large comparison", async () => {
    const shas = Array.from({ length: 250 }, (_, i) => `sha-${i}`);
    const client = makeClient({ compareCommits: shas });
    const commits = await getCommitsBetween(
      client,
      "owner",
      "repo",
      "base-sha",
      "head-sha"
    );
    expect(commits).toEqual(new Set(shas));
    expect(client.rest.repos.compareCommitsWithBasehead).toHaveBeenCalledTimes(
      3
    );
  });

  it("lists everything reachable from head when there is no base", async () => {
    const client = makeClient({ listCommits: ["a", "b"] });
    const commits = await getCommitsBetween(
      client,
      "owner",
      "repo",
      null,
      "head-sha"
    );
    expect(commits).toEqual(new Set(["a", "b"]));
    expect(paramsFor(client, "repos.listCommits")).toMatchObject({
      sha: "head-sha",
    });
  });
});

// ---------------------------------------------------------------------------
// getMergedPRsInCommits
// ---------------------------------------------------------------------------

describe("getMergedPRsInCommits", () => {
  it("returns empty array when no PRs exist", async () => {
    const client = makeClient({ listPulls: [] });
    expect(
      await getMergedPRsInCommits(client, "owner", "repo", mergeCommits(1))
    ).toEqual([]);
  });

  it("excludes closed-but-not-merged PRs", async () => {
    // GitHub reports a test merge commit for PRs that were never merged.
    const client = makeClient({
      listPulls: [makePR({ number: 1, merged_at: null })],
    });
    expect(
      await getMergedPRsInCommits(client, "owner", "repo", mergeCommits(1))
    ).toEqual([]);
  });

  it("excludes PRs without a merge commit", async () => {
    const client = makeClient({
      listPulls: [makePR({ merge_commit_sha: null })],
    });
    expect(
      await getMergedPRsInCommits(client, "owner", "repo", mergeCommits(1))
    ).toEqual([]);
  });

  it("returns only PRs whose merge commit is in the set", async () => {
    const client = makeClient({
      listPulls: [
        makePR({ number: 1 }),
        makePR({ number: 2 }),
        makePR({ number: 3 }),
      ],
    });
    const prs = await getMergedPRsInCommits(
      client,
      "owner",
      "repo",
      mergeCommits(2)
    );
    expect(prs.map((p) => p.number)).toEqual([2]);
  });

  it("maps PR fields correctly", async () => {
    const client = makeClient({
      listPulls: [
        makePR({
          number: 42,
          title: "Add feature",
          html_url: "https://github.com/owner/repo/pull/42",
          merged_at: "2024-02-01T00:00:00Z",
          user: { login: "bob" },
          labels: [{ name: "release:minor" }, { name: "enhancement" }],
        }),
      ],
    });
    const prs = await getMergedPRsInCommits(
      client,
      "owner",
      "repo",
      mergeCommits(42)
    );
    expect(prs).toHaveLength(1);
    const pr: PR = prs[0];
    expect(pr.number).toBe(42);
    expect(pr.title).toBe("Add feature");
    expect(pr.url).toBe("https://github.com/owner/repo/pull/42");
    expect(pr.author).toBe("bob");
    expect(pr.labels).toEqual(["release:minor", "enhancement"]);
  });

  it("uses 'unknown' when PR user is null", async () => {
    const client = makeClient({
      listPulls: [makePR({ user: null })],
    });
    const [pr] = await getMergedPRsInCommits(
      client,
      "owner",
      "repo",
      mergeCommits(1)
    );
    expect(pr.author).toBe("unknown");
  });

  it("returns PRs in ascending merge order", async () => {
    const client = makeClient({
      listPulls: [
        makePR({ number: 3, merged_at: "2024-03-01T00:00:00Z" }),
        makePR({ number: 1, merged_at: "2024-01-01T00:00:00Z" }),
        makePR({ number: 2, merged_at: "2024-02-01T00:00:00Z" }),
      ],
    });
    const prs = await getMergedPRsInCommits(
      client,
      "owner",
      "repo",
      mergeCommits(1, 2, 3)
    );
    expect(prs.map((p) => p.number)).toEqual([1, 2, 3]);
  });

  it("passes base branch to the API so only PRs targeting that branch are returned", async () => {
    const client = makeClient({ listPulls: [] });
    await getMergedPRsInCommits(client, "owner", "repo", new Set(), "main");
    expect(paramsFor(client, "pulls.list")).toMatchObject({ base: "main" });
  });

  it("defaults baseBranch to master", async () => {
    const client = makeClient({ listPulls: [] });
    await getMergedPRsInCommits(client, "owner", "repo", new Set());
    expect(paramsFor(client, "pulls.list")).toMatchObject({ base: "master" });
  });
});

// ---------------------------------------------------------------------------
// getReleaseContext
// ---------------------------------------------------------------------------

describe("getReleaseContext", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns null latestTag and all PRs when no tags exist", async () => {
    const client = makeClient({
      listTags: [],
      listCommits: ["merge-1"],
      listPulls: [makePR({ number: 1, labels: [{ name: "release:patch" }] })],
    });
    const ctx = await getReleaseContext(
      client,
      "owner",
      "repo",
      "head-sha",
      BumpType.Patch
    );
    expect(ctx.latestTag).toBeNull();
    expect(ctx.mergedPRs).toHaveLength(1);
  });

  it("uses label bump when labels are present", async () => {
    const client = makeClient({
      listTags: [],
      listCommits: ["merge-1"],
      listPulls: [makePR({ labels: [{ name: "release:minor" }] })],
    });
    const ctx = await getReleaseContext(
      client,
      "owner",
      "repo",
      "head-sha",
      BumpType.Patch
    );
    expect(ctx.bump).toBe(BumpType.Minor);
  });

  it("falls back to defaultBump when no release labels", async () => {
    const client = makeClient({
      listTags: [],
      listCommits: ["merge-1"],
      listPulls: [makePR({ labels: [{ name: "bug" }] })],
    });
    const ctx = await getReleaseContext(
      client,
      "owner",
      "repo",
      "head-sha",
      BumpType.Major
    );
    expect(ctx.bump).toBe(BumpType.Major);
  });

  it("returns none bump when defaultBump is none and no labels", async () => {
    const client = makeClient({ listTags: [], listPulls: [] });
    const ctx = await getReleaseContext(
      client,
      "owner",
      "repo",
      "head-sha",
      BumpType.None
    );
    expect(ctx.bump).toBe(BumpType.None);
  });

  it("sets latestTag from highest semver tag", async () => {
    const client = makeClient({
      listTags: [makeTag("v1.0.0"), makeTag("v2.0.0")],
    });
    const ctx = await getReleaseContext(
      client,
      "owner",
      "repo",
      "head-sha",
      BumpType.Patch
    );
    expect(ctx.latestTag).toBe("v2.0.0");
    expect(compareParams(client)).toMatchObject({
      basehead: "sha-v2.0.0...head-sha",
    });
  });

  it("does not repeat or re-count the PR the previous tag shipped", async () => {
    // #1 was released as v1.3.0. GitHub stamped its merged_at after the merge
    // commit, so its timestamp alone makes it look newer than the tag.
    const client = makeClient({
      listTags: [makeTag("v1.3.0", "merge-1")],
      compareCommits: ["merge-2"],
      listPulls: [
        makePR({ number: 1, labels: [{ name: "release:minor" }] }),
        makePR({ number: 2 }),
      ],
    });
    const ctx = await getReleaseContext(
      client,
      "owner",
      "repo",
      "merge-2",
      BumpType.Patch
    );
    expect(ctx.mergedPRs.map((p) => p.number)).toEqual([2]);
    expect(ctx.bump).toBe(BumpType.Patch);
  });

  it("leaves out a PR merged after the commit being released", async () => {
    const client = makeClient({
      listTags: [makeTag("v1.0.0")],
      compareCommits: ["merge-1"],
      listPulls: [
        makePR({ number: 1 }),
        makePR({ number: 2, labels: [{ name: "release:major" }] }),
      ],
    });
    const ctx = await getReleaseContext(
      client,
      "owner",
      "repo",
      "merge-1",
      BumpType.Patch
    );
    expect(ctx.mergedPRs.map((p) => p.number)).toEqual([1]);
    expect(ctx.bump).toBe(BumpType.Patch);
  });

  it("uses highest bump across all PR labels", async () => {
    const client = makeClient({
      listTags: [],
      listCommits: ["merge-1", "merge-2", "merge-3"],
      listPulls: [
        makePR({ number: 1, labels: [{ name: "release:patch" }] }),
        makePR({ number: 2, labels: [{ name: "release:minor" }] }),
        makePR({ number: 3, labels: [{ name: "release:patch" }] }),
      ],
    });
    const ctx = await getReleaseContext(
      client,
      "owner",
      "repo",
      "head-sha",
      BumpType.Patch
    );
    expect(ctx.bump).toBe(BumpType.Minor);
  });

  it("forwards baseBranch to getMergedPRsSince", async () => {
    const client = makeClient({ listTags: [], listPulls: [] });
    await getReleaseContext(
      client,
      "owner",
      "repo",
      "head-sha",
      BumpType.Patch,
      "main"
    );
    // The pulls.list call should have received base: "main"
    const pullsCall = (
      client.paginate as ReturnType<typeof vi.fn>
    ).mock.calls.find(([endpoint]: [unknown]) => endpoint === "pulls.list");
    expect(pullsCall).toBeDefined();
    expect(pullsCall![1]).toMatchObject({ base: "main" });
  });
});
