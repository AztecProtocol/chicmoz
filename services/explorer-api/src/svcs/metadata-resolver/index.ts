import { parseGithubPrUrl, parseGovernanceForumUrl } from "@chicmoz-pkg/types";
import { logger } from "../../logger.js";

export type GovernanceProposalMetadata = {
  title: string | null;
  github_pr: {
    org: string;
    repo: string;
    number: number;
    title: string;
    merged: boolean;
    url: string;
  } | null;
  forum_link: string | null;
  description: string | null;
};

const GITHUB_TOKEN = process.env.GITHUB_TOKEN ?? undefined;

const REQUEST_TIMEOUT_MS = 5_000;
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_REDIRECTS = 3;

/** Follows a redirect only to the host that was asked, or to the subdomain dweb.link gives each document. */
const fetchWithinHost = async (
  url: string,
  init: RequestInit,
): Promise<Response> => {
  const { host } = new URL(url);
  let target = new URL(url);
  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
    const response = await fetch(target.href, { ...init, redirect: "manual" });
    const location = response.headers.get("location");
    if (response.status < 300 || response.status > 399 || !location) {
      return response;
    }
    await response.body?.cancel();
    target = new URL(location, target);
    if (
      target.protocol !== "https:" ||
      !(
        target.host === host ||
        (host === "dweb.link" && target.host.endsWith(".ipfs.dweb.link"))
      )
    ) {
      throw new Error(`redirected to ${target.origin}`);
    }
  }
  throw new Error(`redirected more than ${MAX_REDIRECTS} times`);
};

/** One GET, bounded in time and size to the end of its body. */
const get = async (
  url: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: string }> => {
  const response = await fetchWithinHost(url, {
    headers,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength;
    if (size > MAX_BODY_BYTES) {
      throw new Error(`the body is over ${MAX_BODY_BYTES} bytes`);
    }
    chunks.push(chunk);
  }
  return {
    status: response.status,
    body: Buffer.concat(chunks).toString("utf8"),
  };
};

/** Outside text as Postgres stores it: no U+0000, and in JSONB no lone surrogate, which the cut can leave too. */
const text = (value: unknown): string | null =>
  typeof value === "string"
    ? value.slice(0, 500).replaceAll("\0", "").toWellFormed()
    : null;

type PullRequest = { title: string; body: string | null; merged: boolean };

/** The pull request, or null when GitHub answers that there is none. */
const fetchGitHubPR = async (
  org: string,
  repo: string,
  number: number,
): Promise<PullRequest | null> => {
  const { status, body } = await get(
    `https://api.github.com/repos/${org}/${repo}/pulls/${number}`,
    {
      Accept: "application/vnd.github+json",
      "User-Agent": "AztecScan/1.0",
      ...(GITHUB_TOKEN ? { Authorization: `Bearer ${GITHUB_TOKEN}` } : {}),
    },
  );
  if (status === 404 || status === 410) {
    return null;
  }
  // GitHub answers a rate limit with a 403 as well as with a 429.
  if (status !== 200) {
    throw new Error(`GitHub answered ${status}`);
  }
  const data = JSON.parse(body) as PullRequest;
  return { title: data.title, body: data.body, merged: data.merged ?? false };
};

const extractForumLink = (body: string | null): string | null => {
  if (!body) {
    return null;
  }
  for (const [candidate] of body.matchAll(/https:\/\/[^\s<>")\]]+/gi)) {
    const forumLink = parseGovernanceForumUrl(candidate);
    if (forumLink) {
      return forumLink;
    }
  }
  return null;
};

/** The content at a path of `ipfsPath`, from the first gateway that has it. */
const fetchIpfsContent = async (path: string): Promise<string> => {
  const failures: string[] = [];
  for (const gateway of ["ipfs.io", "cloudflare-ipfs.com", "dweb.link"]) {
    try {
      const { status, body } = await get(`https://${gateway}${path}`);
      if (status === 200) {
        return body;
      }
      failures.push(String(status));
    } catch (e) {
      failures.push(String(e));
    }
  }
  throw new Error(`no IPFS gateway has it: ${failures.join(", ")}`);
};

/** `/ipfs/<cid>/...` for a URI that names content on IPFS, directly or at a gateway. */
const ipfsPath = (uri: string): string | null => {
  if (!URL.canParse(uri)) {
    return null;
  }
  const { protocol, host, pathname } = new URL(uri);
  const named = {
    "ipfs:": `/ipfs/${host}${pathname}`,
    "https:": pathname.slice(pathname.indexOf("/ipfs/")),
  }[protocol];
  const [, root, rest = ""] =
    /^(\/ipfs\/[A-Za-z0-9]+)(\/.*)?$/.exec(named ?? "") ?? [];
  if (!root) {
    return null;
  }
  // As a gateway's URL it is parsed by other rules than under `ipfs:`, and
  // must still lead to the same content.
  const asked = new URL(`${root}${rest}`, "https://ipfs.io").pathname;
  return asked === root || asked.startsWith(`${root}/`) ? asked : null;
};

const parseIpfsMetadata = (
  content: string,
): Pick<GovernanceProposalMetadata, "title" | "description"> => {
  try {
    const parsed = JSON.parse(content) as Record<string, unknown>;
    return {
      title: text(parsed.title) ?? text(parsed.name),
      description: text(parsed.description) ?? text(parsed.body),
    };
  } catch {
    // Treat as markdown or plain text
    return {
      title: text(content.match(/^#\s+(.+)$/m)?.[1]),
      description: text(content),
    };
  }
};

const lookUp = async (uri: string): Promise<GovernanceProposalMetadata> => {
  const nothingFound: GovernanceProposalMetadata = {
    title: null,
    github_pr: null,
    forum_link: null,
    description: uri,
  };

  const githubPr = parseGithubPrUrl(uri);
  if (githubPr) {
    const { org, repo, number, url } = githubPr;
    const pr = await fetchGitHubPR(org, repo, number);
    if (!pr) {
      return nothingFound;
    }
    const title = text(pr.title) ?? "";
    return {
      title,
      github_pr: {
        org,
        repo,
        number,
        title,
        merged: pr.merged,
        url,
      },
      forum_link: extractForumLink(pr.body),
      description: text(pr.body),
    };
  }

  const forumLink = parseGovernanceForumUrl(uri);
  if (forumLink) {
    return { ...nothingFound, forum_link: forumLink, description: null };
  }

  const path = ipfsPath(uri);
  if (path) {
    const content = await fetchIpfsContent(path);
    return content
      ? { ...nothingFound, ...parseIpfsMetadata(content) }
      : nothingFound;
  }

  return nothingFound;
};

/**
 * What a payload's URI leads to, or null when a host it leads to gave no
 * answer: it may give one later. Takes up to 15 s, the three IPFS gateways'
 * timeouts.
 */
export const resolvePayloadMetadata = async (
  uri: string,
): Promise<GovernanceProposalMetadata | null> => {
  try {
    return await lookUp(uri);
  } catch (e) {
    logger.warn(`No metadata for the proposal URI ${uri}: ${String(e)}`);
    return null;
  }
};
