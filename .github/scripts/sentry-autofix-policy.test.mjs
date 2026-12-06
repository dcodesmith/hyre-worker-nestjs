import assert from "node:assert/strict";
import test from "node:test";
import { evaluateAutofixPolicy } from "./sentry-autofix-policy.mjs";

test("allows small low-risk NestJS fix with regression test", () => {
  const result = evaluateAutofixPolicy({
    isDraft: false,
    branchName: "fix/sentry-hyre-worker-nestjs-18",
    files: [
      { path: "src/search/search.service.ts", additions: 5, deletions: 2 },
      { path: "src/search/search.service.spec.ts", additions: 22, deletions: 0 },
    ],
  });
  assert.equal(result.eligible, true);
  assert.deepEqual(result.reasons, []);
});

test("rejects missing test file and oversized diff", () => {
  const result = evaluateAutofixPolicy({
    isDraft: false,
    branchName: "fix/sentry-hyre-worker-nestjs-18",
    files: [{ path: "src/search/search.service.ts", additions: 160, deletions: 0 }],
  });
  assert.equal(result.eligible, false);
  assert.match(result.reasons.join(" "), /test file/);
  assert.match(result.reasons.join(" "), /exceeds cap/);
});

test("blocks auth, payments, webhooks, prisma migrations, fly.toml, and sentry files", () => {
  for (const sensitivePath of [
    "prisma/schema.prisma",
    "src/auth/auth.guard.ts",
    "src/payments/payments.service.ts",
    "src/webhooks/flutterwave.controller.ts",
    "src/sentry.ts",
    "fly.toml",
    "package.json",
  ]) {
    const result = evaluateAutofixPolicy({
      isDraft: false,
      branchName: "fix/sentry-hyre-worker-nestjs-18",
      files: [
        { path: sensitivePath, additions: 2, deletions: 1 },
        { path: "src/fix.spec.ts", additions: 10, deletions: 0 },
      ],
    });
    assert.equal(result.eligible, false, `Expected ${sensitivePath} to be blocked`);
  }
});
