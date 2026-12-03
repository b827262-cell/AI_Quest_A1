import { mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";

const [diffPath, testPath, reportPath, ...paths] = process.argv.slice(2);
if (!diffPath || !testPath || !reportPath || !paths.length) {
  console.error("Usage: node scripts/pm-amd-student-review.mjs SANITIZED_DIFF TEST_EVIDENCE NEW_REPORT FILE [FILE ...]");
  process.exit(2);
}

const hash = (data) => createHash("sha256").update(data).digest("hex");
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
const root = realpathSync(git("rev-parse", "--show-toplevel"));
function snapshot() {
  const files = [...new Set(paths)].sort().map((path) => {
    const requested = resolve(root, path);
    const absolute = realpathSync(requested);
    const name = relative(root, absolute);
    if (name !== path || name.startsWith("../") || absolute !== requested || !statSync(absolute).isFile()) {
      throw new Error("Invalid review file");
    }
    return [name, hash(readFileSync(absolute))];
  });
  return { head: git("rev-parse", "HEAD"), scope: hash(JSON.stringify(files)) };
}

const { callSystemOne, sanitizeText, RISK_CRITERIA, CLEF_REJECT_ESCALATION_THRESHOLD } = await import(
  pathToFileURL(join(homedir(), ".pi/agent/lib/amd-decision-engine.ts")).href
);
const before = snapshot();
const excerpts = sanitizeText(readFileSync(diffPath, "utf8")).text.trim();
const tests = sanitizeText(readFileSync(testPath, "utf8")).text.trim();
const diff = hash(excerpts);
const text = [
  `GIT_HEAD_SHA: ${before.head}`, `DIFF_SHA256: ${diff}`, `WORKTREE_SCOPE_SHA256: ${before.scope}`,
  "## Sanitized Diff", excerpts, "## Objective Test Evidence", tests
].join("\n");
if (!excerpts || !tests || Buffer.byteLength(text) > 7_000) {
  console.error("REVIEW_REQUIRED: missing or oversized evidence");
  process.exit(1);
}

const availability = { true: "Supported by evidence", false: "Gap or missing evidence" };
const isolation = {
  type: "bool", criteria: availability,
  instructions: "Does server-side authorization protect private questions, drafts, and note copies across students?"
};
const integrity = {
  type: "bool", criteria: availability,
  instructions: "Do publishing, pagination, and note conversion preserve correct visibility and retry behavior?"
};
const testCoverage = {
  type: "bool", criteria: availability,
  instructions: "Do the reported objective checks cover the main ownership, publishing and idempotency requirements?"
};

const start = performance.now();
const state = { evidenceBundle: text };
const signal = AbortSignal.timeout(55_000);
const [d3, clef] = await Promise.all([
  callSystemOne("d3", state, {
    risk_score: {
      type: "score", criteria: [...RISK_CRITERIA],
      instructions: "Rate residual release risk for the student questions feature using the evidence."
    },
    is_high_risk: {
      type: "bool", instructions: "Is there high residual risk in this exact scope?",
      criteria: { true: "High risk", false: "Not high risk" }
    },
    isolation, integrity, testCoverage
  }, signal),
  callSystemOne("Clef", state, {
    decision: {
      type: "choice", instructions: "Independently assess whether student questions should pass Shadow Mode review.",
      criteria: { approve: "Evidence sufficient", approve_with_conditions: "Residual gaps requiring follow-up", reject: "Blocking issue or insufficient evidence" }
    },
    isolation, integrity, testCoverage
  }, signal),
]);
const { score: rawScore, confidence } = d3.answers.risk_score ?? {};
const normalizedScore = Number.isFinite(rawScore) ? (rawScore / (RISK_CRITERIA.length - 1)) * 10 : null;
const rejectProbability = clef.answers.decision?.probabilities?.reject;
const highRiskProbability = d3.answers.is_high_risk?.probability;
const healthy = [d3, clef].every((model) => model.stopReason === "stop" && !model.truncationRisk);
const after = snapshot();
const unchanged = after.head === before.head && after.scope === before.scope;
const decision = unchanged && healthy && normalizedScore !== null && normalizedScore < 5 &&
  Number.isFinite(highRiskProbability) && highRiskProbability < 0.5 &&
  Number.isFinite(rejectProbability) && rejectProbability <= CLEF_REJECT_ESCALATION_THRESHOLD &&
  clef.answers.decision?.choice === "approve" ? "SHADOW_APPROVE" : "REVIEW_REQUIRED";

function withoutProviderError(model) {
  const { errorMessage: _error, ...safe } = model;
  return safe;
}

const report = {
  task: "AMD-STUDENT-QA", mode: "gate-out", shadowMode: true,
  head: before.head, diffSha256: diff, scopeSha256: before.scope, scopeFiles: paths, bundleSha256: hash(text),
  reviewedScopeUnchanged: unchanged, classifierCalls: 2, chatModelCalls: 0,
  decision, d3: withoutProviderError(d3), clef: withoutProviderError(clef), elapsedMs: Math.round(performance.now() - start),
  scoreNormalization: { criteria: RISK_CRITERIA, rawScore, confidence, normalizedScore, formula: "(rawScore / (criteria.length - 1)) * 10" }
};
mkdirSync(dirname(reportPath), { recursive: true });
writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, { flag: "wx", mode: 0o600 });
console.log(decision);
process.exitCode = decision === "REVIEW_REQUIRED" ? 1 : 0;
