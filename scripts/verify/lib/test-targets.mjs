import { createHash } from "node:crypto";
import { globSync } from "node:fs";
import { relative } from "node:path";

export const UNIT_TARGETS = Object.freeze({
  ci: [
    "tests/browser-contracts.test.ts",
    "tests/browser-url.test.ts",
    "tests/browser-host-core.test.ts",
    "tests/browser-host.integration.test.ts",
    "tests/browser-broker.test.ts",
    "tests/browser-tools.test.ts",
    "tests/browser-tools-gateway.test.ts",
    "tests/worker-browser-install.test.ts",
    "tests/worker-browser-supervisor.test.ts",
    "tests/worker-browser-routing.test.ts",
    "tests/worker-browser-bundle.test.ts",
    "tests/attachment.test.ts",
    "tests/assistant-core.test.ts",
    "tests/assistant-brain-migration.test.ts",
    "tests/assistant-watch-windows.test.ts",
    "tests/chat-side-stage-2-migration.test.ts",
    "tests/chat-side-stage2-observe.test.ts",
    "tests/chat-delegation-visibility.test.ts",
    "tests/feishu.test.ts",
    "tests/feishu-risk.test.ts",
    "tests/channel-delivery.test.ts",
    "tests/channel-actions.test.ts",
    "tests/feishu-ingress.test.ts",
    "tests/feishu-lease.test.ts",
    "tests/feishu-server-boundary.test.ts",
    "tests/assistant-gateway.test.ts",
    "tests/retrospect.test.ts",
    "tests/session-continuity.test.ts",
    "tests/session-handoff.test.ts",
    "tests/assistant-tools.test.ts",
    "tests/approval-card-domain.test.ts",
    "tests/approval-format.test.ts",
    "tests/approval-gateway.test.ts",
    "tests/approval-tools.test.ts",
    "tests/cron-core.test.ts",
    "tests/cron-schedule.test.ts",
    "tests/automation-core.test.ts",
    "tests/automation-http.test.ts",
    "tests/automation-migration.test.ts",
    "tests/agent-prompt.test.ts",
    "tests/agent-run-turn.test.ts",
    "tests/agent-run.test.ts",
    "tests/agent-side-model.test.ts",
    "tests/chat.test.ts",
    "tests/chat-governance.test.ts",
    "tests/chat-member-participation.test.ts",
    "tests/chat-read.test.ts",
    "tests/chat-command-menu.test.ts",
    "tests/thread.test.ts",
    "tests/child-sessions.test.ts",
    "tests/change-feed.test.ts",
    "tests/change-stream.test.ts",
    "tests/current-time.test.ts",
    "tests/execution-wait.test.ts",
    "tests/situation-resolver.test.ts",
    "tests/git-read.test.ts",
    "tests/host-tools.test.ts",
    "tests/contracts.test.ts",
    "tests/data-auth.test.ts",
    "tests/delegation-core.test.ts",
    "tests/delegation-input-dispatch.test.ts",
    "tests/delegation-start.test.ts",
    "tests/delegation-surface.test.ts",
    "tests/crew-resource.test.ts",
    "tests/crew-rules.test.ts",
    "tests/crew-rail-domain.test.ts",
    "tests/crew-rail-state.test.ts",
    "tests/error-mapping.test.ts",
    "tests/execution-accept-fixes-2.test.ts",
    "tests/execution-cancel-authority.test.ts",
    "tests/execution-recovery.test.ts",
    "tests/http-drain.test.ts",
    "tests/id-rekey.test.ts",
    "tests/info-hub-runs.test.ts",
    "tests/instance-setup.test.ts",
    "tests/update.test.ts",
    "tests/lease-contracts.test.ts",
    "tests/lease-grant.test.ts",
    "tests/machine-contracts.test.ts",
    "tests/environment-schema.test.ts",
    "tests/machine-credential-gap.test.ts",
    "tests/mcp-contracts.test.ts",
    "tests/mcp-worker-domain.test.ts",
    "tests/p4d-authority.test.ts",
    "tests/p4d-contracts.test.ts",
    "tests/p8c-forced-removal.test.ts",
    "tests/p8b-lease-wait.test.ts",
    "tests/p8b-timeout-integration.test.ts",
    "tests/mcp-worker.test.ts",
    "tests/mention-write.test.ts",
    "tests/html-block.test.ts",
    "tests/message-markdown-cache.test.ts",
    "tests/migration-rebuild.test.ts",
    "tests/multi-crew-domain.test.ts",
    "tests/pi-host-failure.test.ts",
    "tests/pi-request-usage.test.ts",
    "tests/project.test.ts",
    "tests/project-entry.test.ts",
    "tests/page-title.test.ts",
    "tests/project-lead-collab.test.ts",
    "tests/project-assistant-lead.test.ts",
    "tests/project-lead-migration.test.ts",
    "tests/project-mcp.test.ts",
    "tests/project-skills-install.test.ts",
    "tests/quota-scope.test.ts",
    "tests/rate-limit.test.ts",
    "tests/remote-client-delegation.test.ts",
    "tests/resource-path.test.ts",
    "tests/response-compression.test.ts",
    "tests/remote-tools.test.ts",
    "tests/pi-host-liveness.test.ts",
    "tests/run-attention-domain.test.ts",
    "tests/run-attention-integration.test.ts",
    "tests/repository.test.ts",
    "tests/runtime.test.ts",
    "tests/task-domain.test.ts",
    "tests/task-migration.test.ts",
    "tests/verify-ah-groups.test.ts",
    "tests/verify-preparation.test.ts",
    "tests/tooling.test.ts",
    "tests/tool-surface-project-id.test.ts",
    "tests/verify-runner.test.ts",
    "tests/verify-sandbox.test.ts",
    "tests/verify-targets.test.ts",
    "tests/worker-execution.test.ts",
    "tests/worker-platform.test.ts",
    "tests/worker-remote.test.ts",
    "tests/machine-browse-fence.test.ts",
    "tests/worktree-provider.test.ts",
    "tests/container-provider.test.ts",
    "tests/container-browser.test.ts",
    "tests/workspace-fence.test.ts",
    "tests/workspace-root.test.ts",
    "tests/local-process-registry.test.ts",
    "tests/stray-processes.test.ts",
  ],
  local: [
    "tests/agent-model.test.ts",
    "tests/pi-provider.test.ts",
    "tests/pi-profile-isolation.test.ts",
    "tests/agent-prompt-runner.test.ts",
    "tests/assistant-watch-summary-pi.test.ts",
    "tests/session-summary-pi.test.ts",
    "tests/session-handoff-host.test.ts",
    "tests/session-handoff-runner.test.ts",
    "tests/chat-side-stage2-runner.test.ts",
    "tests/assistant-skill-routing.test.ts",
    "tests/chat-skills-foundation.test.ts",
    "tests/chat-skills-delivery.test.ts",
    "tests/chat-skills-spans.test.ts",
    "tests/project-skills-runtime.test.ts",
    "tests/extension-mcp.test.ts",
    "tests/project-extension.test.ts",
    "tests/project-extension-runner.test.ts",
    "tests/worker-report-budget.test.ts",
  ],
});

export const CI_UNIT_SHARDS = 4;

export function unitShardFiles(files, shard) {
  if (shard === undefined) return files;
  const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(shard);
  if (!match || Number(match[2]) !== CI_UNIT_SHARDS || Number(match[1]) > CI_UNIT_SHARDS)
    throw new Error(`Expected --shard <1..${CI_UNIT_SHARDS}>/${CI_UNIT_SHARDS}`);
  return files.filter(
    (file) =>
      createHash("sha256").update(file).digest().readUInt32BE(0) % CI_UNIT_SHARDS ===
      Number(match[1]) - 1,
  );
}

export function unitExecution(files, report, root) {
  const executedFiles = report.testResults.map(({ name }) =>
    relative(root, name).split("\\").join("/"),
  );
  const missingFiles = files.filter((file) => !executedFiles.includes(file));
  const unexpectedFiles = executedFiles.filter((file) => !files.includes(file));
  return {
    executedFiles,
    missingFiles,
    unexpectedFiles,
    complete:
      missingFiles.length === 0 &&
      unexpectedFiles.length === 0 &&
      new Set(executedFiles).size === executedFiles.length,
    success:
      report.success === true &&
      report.numFailedTests === 0 &&
      report.numPendingTests === 0 &&
      report.numTodoTests === 0,
    tests: report.numTotalTests,
    failed: report.numFailedTests,
    skipped: report.numPendingTests,
  };
}

export function validateUnitTargets(root) {
  const actual = globSync("tests/**/*.test.ts", { cwd: root }).sort();
  const classified = Object.values(UNIT_TARGETS).flat().sort();
  if (
    new Set(classified).size !== classified.length ||
    JSON.stringify(actual) !== JSON.stringify(classified)
  )
    throw new Error("Unit test inventory changed; classify every test file before running targets");
  return UNIT_TARGETS;
}
