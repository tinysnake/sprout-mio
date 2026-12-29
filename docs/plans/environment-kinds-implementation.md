# Environment kinds implementation plan

## Goal

A Project chooses one environment kind and keeps one lease lifecycle for every kind. The four kinds are `remote_machine`, `localmachine`, `container` and `worktree`. Agents keep one tool surface and one authority model. The provider owns isolation, provisioning, health and release.

This plan turns `docs/plans/environment-kinds-design.md` into six verifiable PRs. The design doc is the source for the data model and provider interface; this file only fixes the delivery order and the acceptance boundary for each phase.

## Delivery rule

The project does not keep backward-compatibility layers. The target selector is renamed from `machineId` to `environmentId` directly, and every caller in this repository is updated in the same cutover. There is no dual field, no alias and no deprecation window. The earlier arena draft suggested a temporary alias; that suggestion is dropped because it conflicts with `docs/project-conventions.md`.

Each phase is a branch stacked on the previous phase. A phase may add scaffolding that is not active yet, but it must not leave two live authorities for the same fact. A phase is done only when its targeted tests and typecheck pass.

## Phase 1: target schema and project binding

Branch: `env/1-schema`, base `main`.

Scope:

- Add `environment_host`, `environment`, `project_environment`, `environment_boundary` and `environment_resource` to `src/db/schema.ts`.
- Add `environment_kind`, `environment_settings_json` and `environment_revision` to `project_profile`; add the unique key `(project_id, environment_kind)` used by the membership foreign key.
- Add `src/contracts/environment.ts` for the four kinds, IDs, host, target, membership, boundary and resource views.
- Add `environmentKind` to `src/contracts/project-config.ts` and the profile response. The settings JSON and revision stay internal until Phase 6.
- Backfill every existing `machine` into an `environment_host` and every `project_machine` into an `environment` plus `project_environment`. Existing rows become `remote_machine`.
- Add `tests/environment-schema.test.ts` for the kind/host constraints, the one-kind membership key and the backfill.

Acceptance:

- A fresh database migrates cleanly.
- An old database with machines and project bindings migrates with one `remote_machine` environment per binding and one worker host per machine.
- A `localmachine` membership cannot point at a worker host.
- A second `project_environment` with a different kind is rejected by the profile key.
- `pnpm typecheck` passes.

## Phase 2: lease and remote cutover

Branch: `env/2-cutover`, base `env/1-schema`.

Scope:

- Rename `machine_lease` to `environment_lease` and re-key it to `(project_id, environment_id)`. Carry the same generation, holder, Crew and fencing rules.
- Re-key `lease_authorization`, `lease_grant`, `lease_escrow`, `remote_execution` and `remote_tool_grant` to the environment. Add the pinned `incarnation` where the design requires it.
- Map existing lease rows through the Phase 1 membership: old `(project_id, machine_id)` becomes `(project_id, environment_id)`.
- Update `src/contracts/lease.ts`, `src/server/lease.ts`, `src/server/remote.ts`, `src/server/worker-gateway.ts`, `src/server/mcp-relay.ts`, the extension and browser callers, tests and verify scripts.
- Rename the agent tool field `machineId` to `environmentId` in `src/contracts/remote.ts` and every call site. Keep `machine` as the transport and credential inventory behind a `remote_machine` host.
- Keep the tool names and payload shapes otherwise unchanged.

Acceptance:

- The existing lease, grant, escrow, execution and remote-tool verification passes with the new field names.
- An old lease row is reachable through the new environment key, and the old machine key is gone.
- A stale generation cannot execute on the new target.
- No `machineId` remains in the agent-facing tool schemas.

## Phase 3: localmachine provider

Branch: `env/3-local`, base `env/2-cutover`.

Scope:

- Add the local supervisor host row and the local provider.
- Create an incarnation, claim the writable root through `environment_boundary`, and expose shell, file and process operations through the same remote operation contract.
- Enforce a fail-closed path policy. A request that cannot be confined is rejected; it does not fall back to unrestricted host execution.
- Add health states `ready`, `stopped`, `missing`, `unreachable` and `ambiguous`, and make a confirmed `missing` target require a new incarnation.

Acceptance:

- Acquire, execute, drain and release a localmachine target.
- A shell or file request outside the claimed root is rejected.
- A missing local target cannot reuse the old generation.
- The local provider passes the shared environment-kind contract in `env-kinds.sh` for the operations it supports.

## Phase 4: worktree provider

Branch: `env/4-worktree`, base `env/3-local` (worktree reuses the local execution path).

Scope:

- Add a provider-managed base clone and linked worktrees.
- Serialize Git metadata operations through the shared Git broker lock; keep each worktree's writable checkout separate.
- Implement retain, dirty detection, destroy and `git worktree repair` / `prune` recovery.
- Claim each worktree root through `environment_boundary`.

Acceptance:

- Two worktrees of the same Project acquire and write in parallel.
- A second acquire of the same worktree is rejected while it is held.
- A retained dirty worktree reports `dirty: true` on the next acquire.
- An interrupted add or remove is repaired without leaving the broker lock held.

## Phase 5: container provider

Branch: `env/5-container`, base `env/4-worktree`.

Scope:

- Add the Docker provider with pinned image digest, labels, non-root execution and no host socket.
- Create, inspect, stop, remove and recreate containers. Record the provider reference and the incarnation.
- Detect external removal as `missing`; reject exec on a stale generation; create a new incarnation on the next acquire.
- Claim the container workspace through `environment_boundary`.

Acceptance:

- A container target acquires, executes and releases.
- External removal is reported as `missing`, and the next acquire creates a new incarnation.
- Two containers of the same Project use different slots and roots and run in parallel.
- The container provider passes the shared `env-kinds.sh` contract.

## Phase 6: project settings, release policy and full verification

Branch: `env/6-settings`, base `env/5-container`.

Scope:

- Validate `environment_settings_json` against the selected kind, including release policy (`retain` / `destroy`, container stop/remove/keep, worktree keep/remove-if-clean/force-remove).
- Expose the kind and release policy in Project settings. The page shape is chosen by the Human from two or three comparable options before implementation.
- Add the hermetic `env-kinds.sh` contract that runs the same acquire, execute, file, process, health and release assertions against every provider.
- Run the full `pnpm verify` and record the verified commit.

Acceptance:

- A Project cannot switch kind while a lease or live resource exists.
- Release follows the selected policy and is idempotent.
- All four providers pass `env-kinds.sh`.
- The full `pnpm verify` passes on the integration head.

## Dependencies

`1 → 2 → 3 → 4 → 5 → 6`. The provider phases are a linear stack: each phase branch is based on the previous phase branch, so there is no parallel provider worktree to reconcile later.

## Risks

- Localmachine confinement is a policy boundary, not an OS jail. The provider must fail closed rather than claim containment it cannot prove. On Linux this means bubblewrap + seccomp: missing `bwrap`, unsupported CPU architecture or a failed containment probe returns `machine_unavailable`/`unreachable` instead of running unsandboxed on the host. CI installs `bubblewrap` on the Ubuntu runner for the contracts group and portable unit shards so Linux containment tests execute instead of reporting skipped.
- Linux network isolation uses a private network namespace (`--unshare-net`), so workloads have no host or external network access in this first version.
- The seccomp denylist (x64/arm64 syscall numbers checked against `unistd_64.h`/`asm-generic/unistd.h`) blocks ptrace/process_vm, keyrings, io_uring, bpf, perf_event_open, userfaultfd, mount-related syscalls, modules/kexec/reboot/swap/acct and clock setting. It is a denylist: new or obscure kernel attack surface is not automatically covered and must be extended deliberately.
- Temporary 2A deviation: worktree targets bind the shared `base.git` writable into the sandbox. Refs/objects are shared with sibling worktrees, so a malicious shell could theoretically rewrite sibling branches or worktree metadata; the Git broker lock and lease are only soft constraints. This must converge to the lease-gated Git broker with scoped refs; sibling checkouts remain masked and non-writable.
- Worktrees share Git object and ref storage. Only metadata operations are serialized; the writable checkouts stay separate.
- Container availability depends on the host. A missing Docker runtime is a capability error, not a silent fallback to host execution.
- The Project settings page needs a Human-selected shape before Phase 6 UI work starts.
