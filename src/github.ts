import { getOctokit } from "@actions/github";
import semver from "semver";
import { parseTag, resolveBump, resolveBumpFromLabels } from "./version.js";
import type { BumpType } from "./version.js";

export type Octokit = ReturnType<typeof getOctokit>;

/** A merged PR relevant to the release. */
export interface PR {
  number: number;
  title: string;
  url: string;
  author: string;
  labels: string[];
}

/** Result of resolving the next release from the repository state. */
export interface ReleaseContext {
  /** The latest semver tag found, or null if none exists. */
  latestTag: string | null;
  /** PRs first shipped by this release, i.e. merged since the latest tag. */
  mergedPRs: PR[];
  /** The effective bump type after applying labels and default. */
  bump: BumpType;
}

/**
 * Returns an authenticated Octokit client.
 */
export function createClient(token: string): Octokit {
  return getOctokit(token);
}

/** A semver tag and the commit it points at. */
export interface SemverTag {
  name: string;
  sha: string;
}

/**
 * Fetches all tags from the repo and returns the highest valid semver tag
 * (e.g. "v1.2.3"), or null if none exist.
 *
 * The GitHub API returns tags sorted by commit date descending — NOT by
 * semver — so the highest version could appear on any page. We must walk
 * every page before we can be certain we have the global maximum.
 * `client.paginate` fetches all pages, guaranteeing no tag is missed.
 */
export async function getLatestSemverTag(
  client: Octokit,
  owner: string,
  repo: string
): Promise<SemverTag | null> {
  // All pages are fetched here — the highest semver tag is not guaranteed
  // to appear first because the API orders by commit date, not version.
  const tags = await client.paginate(client.rest.repos.listTags, {
    owner,
    repo,
    per_page: 100,
  });

  let latest: SemverTag | null = null;

  for (const tag of tags) {
    const parsed = parseTag(tag.name);
    if (parsed === null) continue;
    if (latest === null || semver.gt(parsed, parseTag(latest.name)!)) {
      // commit.sha is the tagged commit, for annotated tags too.
      latest = { name: tag.name, sha: tag.commit.sha };
    }
  }

  return latest;
}

/**
 * Returns the SHAs of the commits that are reachable from `head` but not from
 * `base`. If `base` is null, returns every commit reachable from `head`.
 */
export async function getCommitsBetween(
  client: Octokit,
  owner: string,
  repo: string,
  base: string | null,
  head: string
): Promise<Set<string>> {
  if (base === null) {
    const commits = await client.paginate(client.rest.repos.listCommits, {
      owner,
      repo,
      sha: head,
      per_page: 100,
    });
    return new Set(commits.map((commit) => commit.sha));
  }

  // A comparison is an object with a page of commits inside it, not a list, so
  // page through it by hand.
  const shas = new Set<string>();
  const perPage = 100;

  for (let page = 1; ; page++) {
    const { data } = await client.rest.repos.compareCommitsWithBasehead({
      owner,
      repo,
      basehead: `${base}...${head}`,
      per_page: perPage,
      page,
    });
    for (const commit of data.commits) shas.add(commit.sha);
    if (data.commits.length < perPage) return shas;
  }
}

/**
 * Returns PRs that were merged into `baseBranch` by one of `commits`.
 *
 * Results are ordered oldest-merged-first for changelog readability.
 *
 * Implementation notes:
 * - A PR belongs to a release if its `merge_commit_sha` (the merge, squash or
 *   last rebased commit) is one of the release's commits. Timestamps cannot
 *   answer this: GitHub can set `merged_at` later than the merge commit's
 *   date, and a PR merged while a release is running is not part of it.
 * - We pass `base: baseBranch` so the API filters server-side; only PRs
 *   whose target branch is `baseBranch` are returned.
 * - We do NOT attempt early termination. A PR opened long ago may have been
 *   merged recently, so every page has to be checked.
 */
export async function getMergedPRsInCommits(
  client: Octokit,
  owner: string,
  repo: string,
  commits: Set<string>,
  baseBranch = "master"
): Promise<PR[]> {
  const pulls = await client.paginate(client.rest.pulls.list, {
    owner,
    repo,
    state: "closed",
    base: baseBranch,
    sort: "created",
    direction: "desc",
    per_page: 100,
  });

  const interim: { pr: PR; mergedAt: Date }[] = [];

  for (const raw of pulls) {
    // Closed but not merged (e.g. declined PRs).
    if (!raw.merged_at) continue;

    if (!raw.merge_commit_sha || !commits.has(raw.merge_commit_sha)) continue;

    interim.push({
      pr: {
        number: raw.number,
        title: raw.title,
        url: raw.html_url,
        author: raw.user?.login ?? "unknown",
        labels: raw.labels.map((l) =>
          typeof l === "string" ? l : (l.name ?? "")
        ),
      },
      mergedAt: new Date(raw.merged_at),
    });
  }

  return interim
    .sort((a, b) => a.mergedAt.getTime() - b.mergedAt.getTime())
    .map((item) => item.pr);
}

/**
 * Resolves the full release context for a repository:
 * - Finds the latest semver tag.
 * - Fetches PRs merged into `baseBranch` between that tag and `sha`.
 * - Determines the effective bump from PR labels + defaultBump.
 */
export async function getReleaseContext(
  client: Octokit,
  owner: string,
  repo: string,
  sha: string,
  defaultBump: BumpType,
  baseBranch = "master"
): Promise<ReleaseContext> {
  const latest = await getLatestSemverTag(client, owner, repo);

  const commits = await getCommitsBetween(
    client,
    owner,
    repo,
    latest?.sha ?? null,
    sha
  );

  const mergedPRs = await getMergedPRsInCommits(
    client,
    owner,
    repo,
    commits,
    baseBranch
  );

  const allLabels = mergedPRs.flatMap((pr) => pr.labels);
  const fromLabels = resolveBumpFromLabels(allLabels);
  const bump = resolveBump(allLabels, defaultBump);

  void fromLabels;

  return { latestTag: latest?.name ?? null, mergedPRs, bump };
}
