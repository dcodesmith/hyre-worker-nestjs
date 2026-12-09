import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

function readRepositoryFile(path: string): string {
  return readFileSync(join(process.cwd(), path), "utf8");
}

function githubExpression(value: string): string {
  return ["$", "{{ ", value, " }}"].join("");
}

describe("deployment environment configuration", () => {
  it("keeps development and production on separate Fly apps", () => {
    const developmentConfig = readRepositoryFile("fly.toml");
    const previewConfig = readRepositoryFile("fly.preview.toml");
    const productionConfig = readRepositoryFile("fly.production.toml");

    expect(developmentConfig).toContain("app = 'hyre-worker-nestjs'");
    expect(developmentConfig).toContain("APP_ENV = 'development'");
    expect(developmentConfig).toContain(
      "WEBSITE_URL = 'https://hyre-web-development.tripdly.workers.dev'",
    );
    expect(previewConfig).toContain(
      'WEBSITE_URL = "https://hyre-web-development.tripdly.workers.dev"',
    );
    expect(productionConfig).toContain('app = "hyre-worker-nestjs-production"');
    expect(productionConfig).toContain('APP_ENV = "production"');
    expect(productionConfig).toContain('WEBSITE_URL = "https://tripdly.com"');
    expect(productionConfig).toContain('DOMAIN = "https://api.tripdly.com"');
    expect(productionConfig).toContain('AUTH_BASE_URL = "https://api.tripdly.com"');
    expect(previewConfig).toContain('auto_stop_machines = "stop"');
    expect(previewConfig).toContain("min_machines_running = 0");
    expect(developmentConfig).toContain("auto_stop_machines = 'stop'");
    expect(developmentConfig).toContain("min_machines_running = 0");
    expect(productionConfig).toMatch(/^\s*auto_stop_machines\s*=\s*"off"/m);
    expect(productionConfig).toMatch(/^\s*min_machines_running\s*=\s*1\b/m);
    expect(productionConfig).not.toContain("PRE-LAUNCH COST SAVER");
    expect(productionConfig).toContain("[[http_service.checks]]");
    expect(productionConfig).toContain('path = "/health"');
    expect(productionConfig).toContain(
      'TRUSTED_ORIGINS = "https://tripdly.com,https://www.tripdly.com,https://api.tripdly.com"',
    );
    expect(productionConfig).toContain(
      'release_command = "/bin/sh scripts/run-prisma-migrations.sh"',
    );
  });

  it("deploys development against the long-lived Neon development branch", () => {
    const workflow = readRepositoryFile(".github/workflows/fly-deploy.yml");

    expect(workflow).toContain("branch_name: development");
    expect(workflow).toContain("parent_branch: main");
    expect(workflow).toContain(
      `DATABASE_URL: ${githubExpression("steps.neon_development.outputs.db_url_pooled")}`,
    );
    expect(workflow).toContain(
      `DIRECT_DATABASE_URL: ${githubExpression("steps.neon_development.outputs.db_url")}`,
    );
    expect(workflow).toContain('--env "APP_ENV=development"');
    expect(workflow).toContain('--env "DEPLOYMENT_COMMIT=$DEPLOYMENT_COMMIT"');
    expect(workflow).toContain('--env "DEPLOYMENT_VERSION=$DEPLOYMENT_VERSION"');
    expect(workflow).toContain(`DEPLOYMENT_VERSION="dev-\${DEPLOYMENT_COMMIT:0:7}"`);
    expect(workflow).toContain(".deployment.version == $version");
    expect(workflow).toContain(".deployment.commit == $commit");
    expect(workflow).toContain(
      "if: github.event_name != 'workflow_dispatch' || github.ref == 'refs/heads/main'",
    );
  });

  it("forks disposable preview databases from development", () => {
    const workflow = readRepositoryFile(".github/workflows/fly-preview.yml");

    expect(workflow).toContain("Create or reuse Neon development parent");
    expect(workflow).toContain(
      `branch_name: ${githubExpression("needs.setup.outputs.neon_branch")}`,
    );
    expect(workflow).toContain("parent_branch: development");
    expect(workflow).toContain("Migrate legacy preview branch parent");
    expect(workflow).toContain('PREVIEW_PARENT_ID" != "$DEVELOPMENT_BRANCH_ID');
    expect(workflow).toContain("?hard_delete=true");
    expect(workflow).toContain(`DEPLOYMENT_COMMIT: ${githubExpression("github.sha")}`);
    expect(workflow).toContain(`version=pr-\${PR_NUMBER}-\${DEPLOYMENT_COMMIT:0:7}`);
    expect(workflow).toContain(
      `DEPLOYMENT_VERSION=${githubExpression("steps.metadata.outputs.version")}`,
    );
    expect(workflow).toContain(
      "- name: Post schema diff comment to PR\n        continue-on-error: true",
    );
    expect(workflow).toContain(
      "if: contains(github.event.pull_request.labels.*.name, 'database-reset')",
    );
    expect(workflow).toContain("pnpm exec prisma migrate reset --force");
    expect(workflow).not.toContain("prisma migrate reset --force --skip-seed");
    expect(workflow).toContain("Verify preview metadata");
    expect(workflow).toContain("contains(github.event.pull_request.labels.*.name, 'preview')");
    expect(workflow).toContain("date -u --date '+2 days'");
  });

  it("cleans up preview resources when closed or when the preview label is removed", () => {
    const cleanupWorkflow = readRepositoryFile(".github/workflows/fly-preview-cleanup.yml");

    expect(cleanupWorkflow).toContain("- closed");
    expect(cleanupWorkflow).toContain("- unlabeled");
    expect(cleanupWorkflow).toContain(
      "(github.event.action == 'closed' || (github.event.action == 'unlabeled' && github.event.label.name == 'preview'))",
    );
  });

  it("deploys Fly previews onto isolated R2 prefixes without AWS storage secrets", () => {
    const workflow = readRepositoryFile(".github/workflows/fly-preview.yml");

    expect(workflow).not.toContain("STORAGE_DRIVER");
    expect(workflow).toContain(
      `STORAGE_WRITE_PREFIX: previews/pr-${githubExpression("github.event.number")}`,
    );
    expect(workflow).toContain("R2_IMAGES_BUCKET_NAME: hyre-assets-images-development");
    expect(workflow).toContain("R2_DOCS_BUCKET_NAME: hyre-assets-docs-development");
    expect(workflow).toContain(`R2_ACCESS_KEY_ID: ${githubExpression("secrets.R2_ACCESS_KEY_ID")}`);
    expect(workflow).not.toContain("secrets.AWS_ACCESS_KEY_ID");
    expect(workflow).not.toContain("secrets.AWS_SECRET_ACCESS_KEY");
    expect(workflow).not.toContain("AWS_BUCKET_NAME");
    expect(workflow).not.toContain(
      `AWS_ACCESS_KEY_ID: ${githubExpression("secrets.AWS_ACCESS_KEY_ID")}`,
    );
  });

  it("scopes preview R2 cleanup to the exact PR prefix in both buckets", () => {
    const workflow = readRepositoryFile(".github/workflows/fly-preview-cleanup.yml");
    const cleanupScript = readRepositoryFile("scripts/cleanup-preview-r2-objects.sh");

    expect(workflow).toContain(
      `PREVIEW_PREFIX: previews/pr-${githubExpression("github.event.number")}/`,
    );
    expect(cleanupScript).toContain("^previews/pr-[1-9][0-9]*/$");
    expect(workflow).toContain("R2_IMAGES_BUCKET_NAME: hyre-assets-images-development");
    expect(workflow).toContain("R2_DOCS_BUCKET_NAME: hyre-assets-docs-development");
    expect(workflow).toContain("bash scripts/cleanup-preview-r2-objects.sh");
    expect(workflow).toContain(`R2_ACCESS_KEY_ID: ${githubExpression("secrets.R2_ACCESS_KEY_ID")}`);
    expect(workflow).toContain(
      `R2_SECRET_ACCESS_KEY: ${githubExpression("secrets.R2_SECRET_ACCESS_KEY")}`,
    );
    expect(workflow).not.toContain("aws s3");
    expect(workflow).not.toContain("AWS_ACCESS_KEY_ID");
    expect(workflow).not.toContain("AWS_SECRET_ACCESS_KEY");
    expect(workflow).not.toContain("AWS_REGION");
    expect(workflow).not.toContain("AWS_BUCKET_NAME");
    expect(cleanupScript).not.toContain("AWS_ACCESS_KEY_ID=");
    expect(cleanupScript).not.toContain("aws s3");
    expect(workflow).toContain("- name: Install rclone\n        if: always()");
    expect(workflow).toContain("- name: Delete preview R2 objects\n        if: always()");
  });

  it("triggers preview cleanup on pull_request closed and guards manual backlog sweeps", () => {
    const workflow = readRepositoryFile(".github/workflows/fly-preview-cleanup.yml");

    expect(workflow).toContain("\n  pull_request:\n");
    expect(workflow).not.toContain("pull_request_target");
    expect(workflow).toContain(`ref: ${githubExpression("github.event.pull_request.base.ref")}`);
    expect(workflow).toContain(
      "uses: superfly/flyctl-actions/setup-flyctl@ed8efb33836e8b2096c7fd3ba1c8afe303ebbff1",
    );
    expect(workflow).toContain("workflow_dispatch:");
    expect(workflow).toContain("pr_numbers:");
    expect(workflow).toContain("github.ref == 'refs/heads/main'");
  });

  it("only deploys production through an approved manual workflow", () => {
    const workflow = readRepositoryFile(".github/workflows/fly-production.yml");

    expect(workflow).toContain("workflow_dispatch:");
    expect(workflow).not.toContain("pull_request:");
    expect(workflow).not.toMatch(/\n\s+push:/);
    expect(workflow).toContain("git merge-base --is-ancestor");
    expect(workflow).toContain("name: production");
    expect(workflow).toContain("branch_name: main");
    expect(workflow).toContain("branch_name: backup/production-");
    expect(workflow).toContain("fly.production.toml");
    expect(workflow).toContain("Check pre-launch always-on configuration");
    expect(workflow).toContain('.environment == "production"');
    expect(workflow).toContain('--env "DEPLOYMENT_COMMIT=$DEPLOYMENT_COMMIT"');
    expect(workflow).toContain('--env "DEPLOYMENT_VERSION=$DEPLOYMENT_VERSION"');
    expect(workflow).toContain(".deployment.version == $version");
    expect(workflow).toContain(".deployment.commit == $commit");
    expect(workflow).toContain("actions: read");
    expect(workflow).toContain('require_successful_workflow e2e.yml "E2E Tests"');
    expect(workflow).toContain('require_successful_workflow typecheck.yml "Type Check"');
    expect(workflow).toContain(
      'require_successful_workflow fly-deploy.yml "Development deployment"',
    );
    expect(workflow.indexOf("pnpm run db:generate")).toBeGreaterThan(-1);
    expect(workflow.indexOf("pnpm run db:generate")).toBeLessThan(
      workflow.indexOf("pnpm test --run"),
    );
    expect(workflow.match(/--connect-timeout 5 --max-time 10/g)).toHaveLength(2);
  });

  it("validates both long-lived Fly configurations before merge", () => {
    const workflow = readRepositoryFile(".github/workflows/fly-validate.yml");

    expect(workflow).toContain("flyctl config validate --config fly.toml");
    expect(workflow).toContain("flyctl config validate --config fly.production.toml");
  });

  it("creates a version only after a healthy production deployment", () => {
    const packageJson = JSON.parse(readRepositoryFile("package.json")) as Record<string, unknown>;
    const workflow = readRepositoryFile(".github/workflows/fly-production.yml");

    expect(packageJson).not.toHaveProperty("version");
    expect(workflow).toContain("version:");
    expect(workflow).toContain(
      "Version must use stable semantic version format vMAJOR.MINOR.PATCH.",
    );
    expect(workflow).toContain('"repos/$GITHUB_REPOSITORY/releases"');
    expect(workflow).toContain("The first stable production release must be v1.0.0.");
    expect(workflow).not.toContain("git tag --list");
    const usesLines = workflow
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => /^(?:-\s+)?uses:\s+/.test(line));
    expect(usesLines.length).toBeGreaterThanOrEqual(4);
    for (const line of usesLines) {
      expect(line).toMatch(/uses:\s+[^@\s]+@[0-9a-f]{40}(?:\s+#.*)?$/);
    }
    expect(workflow).toMatch(/uses:\s+actions\/checkout@[0-9a-f]{40}\b/);
    expect(workflow).toMatch(/uses:\s+pnpm\/action-setup@[0-9a-f]{40}\b/);
    expect(workflow).toMatch(/uses:\s+actions\/setup-node@[0-9a-f]{40}\b/);
    expect(workflow).toMatch(/uses:\s+superfly\/flyctl-actions\/setup-flyctl@[0-9a-f]{40}\b/);
    expect(workflow).toContain("needs: [verify, deploy]");
    expect(workflow).toContain('gh release create "$RELEASE_VERSION"');
    expect(workflow.indexOf("Verify production health")).toBeLessThan(
      workflow.indexOf('gh release create "$RELEASE_VERSION"'),
    );
    expect(existsSync(join(process.cwd(), ".github/workflows/release-please.yml"))).toBe(false);
  });
});
