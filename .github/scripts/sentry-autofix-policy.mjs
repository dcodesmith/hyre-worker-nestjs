import { execFileSync } from "node:child_process";
import process from "node:process";
import { pathToFileURL } from "node:url";

const MAX_FILES = 5;
const MAX_LINES = 150;

const TEST_FILE_PATTERN = /^(?:(?:src|scripts)\/.+\.(?:test|spec)\.ts|test\/.+\.e2e-spec\.ts)$/i;

const BLOCKED_PATH_PATTERNS = [
  /^\.github\//,
  /^\.cursor\//,
  /^prisma\//,
  /^scripts\//,
  /^package\.json$/,
  /^pnpm-lock\.yaml$/,
  /^fly(\.[^/]+)?\.toml$/,
  /^Dockerfile/,
  /^entrypoint\.sh$/,
  /^vitest(\.[^/]+)?\.config\./,
  /^biome\.json$/,
  /^sonar-project\.properties$/,
  /^\.env/,
  /\.snyk$/,
  /(^|\/)sentry[^/]*\./i,
  /(^|\/)auth(\/|$)/i,
  /(^|\/)guards?(\/|$)/i,
  /(^|\/)payments?(\/|$)/i,
  /(^|\/)billing(\/|$)/i,
  /(^|\/)webhooks?(\/|$)/i,
  /(^|\/)flutterwave(\/|$)/i,
  /(^|\/)mono(\/|$)/i,
  /(^|\/)twilio(\/|$)/i,
  /(^|\/)prisma(\/|$)/i,
];

/**
 * Evaluate deterministic auto-merge eligibility for a `fix/sentry-*` PR.
 * Never trusts self-reported PR labels or body claims.
 */
export function evaluateAutofixPolicy(input) {
  const reasons = [];
  const { isDraft = false, files = [], branchName = "" } = input;

  if (!branchName.startsWith("fix/sentry-")) {
    reasons.push(`Branch "${branchName}" does not match fix/sentry-* prefix.`);
  }
  if (isDraft) {
    reasons.push("PR is marked as Draft.");
  }
  if (files.length === 0) {
    reasons.push("PR contains no changed files.");
  }
  if (files.length > MAX_FILES) {
    reasons.push(`Changed file count (${files.length}) exceeds cap (${MAX_FILES}).`);
  }

  let totalLines = 0;
  let hasTestFile = false;
  const blockedFiles = [];

  for (const file of files) {
    const filePath = String(file.path ?? "");
    const status = String(file.status ?? "M");
    const changed = Number(file.additions ?? 0) + Number(file.deletions ?? 0);
    totalLines += changed;

    if (TEST_FILE_PATTERN.test(filePath) && status !== "D") {
      hasTestFile = true;
    }
    if (BLOCKED_PATH_PATTERNS.some((pattern) => pattern.test(filePath))) {
      blockedFiles.push(filePath);
    }
  }

  if (!hasTestFile) {
    reasons.push("PR must include at least one new or updated test file.");
  }
  if (totalLines > MAX_LINES) {
    reasons.push(`Changed lines (${totalLines}) exceeds cap (${MAX_LINES}).`);
  }
  if (blockedFiles.length > 0) {
    reasons.push(`Touches sensitive paths requiring human review: ${blockedFiles.join(", ")}`);
  }

  return {
    eligible: reasons.length === 0,
    reasons,
    stats: {
      fileCount: files.length,
      totalLines,
      hasTestFile,
      blockedFiles,
    },
  };
}

function readDiffNumstat(baseRef, headRef) {
  const statusOutput = execFileSync(
    "git",
    ["diff", "--no-renames", "--name-status", "-z", `${baseRef}...${headRef}`],
    { encoding: "utf8" },
  );
  const statusTokens = statusOutput.split("\0").filter((token) => token.length > 0);
  const statusByPath = new Map();
  for (let i = 0; i + 1 < statusTokens.length; i += 2) {
    statusByPath.set(statusTokens[i + 1], statusTokens[i].slice(0, 1));
  }

  const output = execFileSync(
    "git",
    ["diff", "--no-renames", "--numstat", "-z", `${baseRef}...${headRef}`],
    { encoding: "utf8" },
  );
  return output
    .split("\0")
    .filter((record) => record.length > 0)
    .map((record) => {
      const [addRaw, delRaw, ...pathParts] = record.split("\t");
      const filePath = pathParts.join("\t");
      const additions = addRaw === "-" ? 0 : Number.parseInt(addRaw, 10) || 0;
      const deletions = delRaw === "-" ? 0 : Number.parseInt(delRaw, 10) || 0;
      return {
        additions,
        deletions,
        path: filePath,
        status: statusByPath.get(filePath) ?? "M",
      };
    });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const baseSha = process.env.BASE_SHA;
  const headSha = process.env.HEAD_SHA ?? "HEAD";
  const branchName = process.env.HEAD_REF ?? "";
  const isDraft = process.env.IS_DRAFT === "true";

  if (!baseSha) {
    throw new Error("BASE_SHA is required");
  }

  const files = readDiffNumstat(baseSha, headSha);
  const result = evaluateAutofixPolicy({ isDraft, files, branchName });
  console.log(JSON.stringify(result, null, 2));
}
