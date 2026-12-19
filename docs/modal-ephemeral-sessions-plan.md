# Modal-backed T3 background sessions

## First experiment. Select the provider by measured restore time

Use the isolated `experiment/ephemeral-resume` branch based on upstream v1.1.38
(`7b6fd45`). Run the unchanged Railway checkpoint path first. The rest of this
document describes the reviewed Modal design, which also supplies the
provider-independent preservation and isolation gates. Choose the provider
before adding dedicated placement or a new driver.

1. Configure a loopback-only VM Bridge with its own `VMBRIDGE_HOME`, dashboard
   key, and database. Connect a dedicated Railway environment with no shared
   services or production credentials. In the Railway provider settings, choose
   **Project token** as the token type and enter the pilot environment ID. Use the default public scratch repository
   in `scripts/live.ts`. Start with the provider-only run, then enable `--agent`
   once the pilot Codex credential is configured. The live script creates and
   deletes provider objects, so use a disposable environment.
2. Run three smoke cycles. Match the VM ID in the live script’s output to the
   bridge’s `[wake …]` trace. Record provider wake, VM preparation and preview,
   T3 start, socket connection, prompt acceptance, and first agent event.
   The existing script measures prompt acceptance and turn completion. Keep
   completion as a separate metric and use T3 events to measure first agent
   output. Capture failures and cleanup results alongside successful timings.
3. If the provider is the bottleneck, compare Modal on the same pinned runtime,
   repository and equivalent saved workspace. If bridge startup dominates, try
   a pinned prebuild and a restore path that skips reinstalling dependencies and
   checking unused harnesses. Preserve access checks and workspace integrity.
   Use at least 20 comparable restores before treating p95 as a release gate.

Pilot target: p95 under 15 seconds from follow-up request to T3 accepting it on a
restored sandbox. Measure initial UI acknowledgement and first agent output
separately. An immediate acknowledgement can improve responsiveness while a
restore is pending. It cannot substitute for meeting the restore target.

```bash
bun scripts/live.ts railway --base http://127.0.0.1:3790
bun scripts/live.ts railway --base http://127.0.0.1:3790 --agent
```

Set `VMBRIDGE_KEY_FILE` to the private key file for the pilot dashboard before
running either command.

### First Railway baseline

The 2026-12-18 provider-only run used Railway's trial-compatible 1 vCPU, 2 GB
sandbox and a public scratch repository. The base built in 91 seconds. The
checkpoint and shutdown took 4.7 seconds, and the restore took 33.2 seconds
through the dashboard readiness check. The restored checkout was readable.

| Restore stage | Time |
|---|---:|
| Railway creates a sandbox from the checkpoint | 8.1 s |
| VM preparation and preview | 4.5 s |
| T3 starts and creates or reuses a session | 18.6 s |
| Socket connection and config | 1.6 s |

This is one run without an agent turn. It establishes that the driver restores
the checkout on a replacement sandbox and that T3 startup is the largest
measured component. It leaves prompt acceptance and first agent output to the
authenticated run.

### Continue the pilot on another VM

1. Check out `experiment/ephemeral-resume` from the Arboreal fork. Install with
   `bun install --frozen-lockfile` using the version pinned in `package.json`.
   Start a fresh loopback VM Bridge with its own `VMBRIDGE_HOME` and dashboard
   key. Use the pilot project token from the operator's secret store. Query
   Railway's `projectToken { environmentId }` using the `Project-Access-Token`
   header to verify scope and discover the environment ID. Enter both through
   the local bridge settings using token type `project-token` and the trial
   size `1x2`. Generate a new local dashboard key on the VM.
2. Run the provider-only baseline on the public scratch repository. Capture
   the bridge's wake lap timings alongside the test script. Confirm the
   sandbox ID changes and the scratch checkout survives. Keep the pilot
   sequential to avoid overlapping measurements and trial capacity limits.
3. Split the current `start T3, session` lap into process launch, guest-local
   readiness, provider preview readiness, and session-token creation. Test
   a guest-local readiness probe on Railway after proving the timing delta
   and verifying authentication and transport still work. Reuse the existing
   base image and compare against the baseline. Keep the first implementation
   focused on restore latency.
4. After the provider-only result is repeatable, configure only the Codex
   harness using an approved development credential. Run the restore with
   `--agent`, then prove a follow-up in the same T3 thread and Codex session
   across physical sandbox replacement, including tracked and untracked test
   edits. Use dummy credentials for checkpoint-boundary tests. Keep real
   credentials out of checkpointed state before running authenticated captures.

At handoff, the branch has passed type checking and the upstream lifecycle test
file, and one Railway provider-only run completed and deleted its test sandbox.
The separate Railway test environment has a reusable base checkpoint. Move the
configuration through the secret store. There is no need to copy the original
bridge database, encryption key, CLI login, or dashboard password.

### Second Railway session: T3 startup, credentials and resume

On 2026-12-18 a fresh loopback bridge on a developer VM continued the pilot. The
project token resolved to project `vmbridge-resume-pilot`, environment `pilot`,
which has no services. Railway ran at `1x2` with T3 0.1.16 pinned. The base built
in 86 seconds. The first provider-only run reproduced the baseline shape. The
wake took 23.1 s, of which Railway took 5.4 s, preparation 3.0 s, T3 13.4 s, and
the socket and config 0.9 s. The checkout survived on the replacement sandbox.

**Where T3 startup goes.** The `start T3` lap is now split into sub-laps. On a
restore, the SDK's process launch takes about 2.1 s, which is four or five Railway
exec round trips of about 450 ms each. T3 then takes 6 to 12 s to answer on
loopback, and the preview follows 0.4 to 0.8 s later. The default path adds about
2.6 s for a descriptor probe exec and a fingerprint read. Session-token creation
(4.6 s) happens only on a VM's first start. T3 is slow because a restored Railway
disk loads lazily. T3 boots in 2.1 s on a warm disk. A cold `node` through Railway's
mise shim takes 1.9 s against 0.06 s warm.

**Guest-local readiness.** `VMBRIDGE_T3_READY=guest`, or a `t3-readiness` file in
`VMBRIDGE_HOME`, waits for T3 inside the guest. It uses one bash exec over
`/dev/tcp` that returns the descriptor and the sign-in fingerprint, then a direct
HTTP wait on the preview. `prepareVm` probes with bash instead of Node. `split`
times the default path's steps one after another. Three variants were measured
and dropped. A Node poller in the guest slowed T3's start by about 3 s on one
vCPU. Prefetching T3's, Node's and mise's binaries competed with the boot. Starting
T3's runtime directly instead of its npm launcher did not reach HTTP readiness
sooner. Through the public preview, only the descriptor answers without a
token. The RPC, socket ticket and `/ws` routes return 401.

Forty-six interleaved restores ran on a fresh VM, with 20 in each mode and 6 split.
All completed, each on a new sandbox ID with the checkout intact.

| p50 / p95 | Default (`preview`) | `guest` |
|---|---:|---:|
| Request to ready | 33.7 / 42.2 s | 33.1 / 38.3 s |
| Railway restore | 16.6 / 21.6 s | 17.4 / 20.1 s |
| Bridge-controlled (total minus restore) | 17.4 / 21.2 s | 16.8 / 18.9 s |
| Preparation | 3.4 / 5.0 s | 1.7 / 1.8 s |
| T3 start | 12.5 / 15.0 s | 11.8 / 14.6 s |
| Socket and config | 1.5 / 2.3 s | 2.7 / 3.4 s |

Guest-local readiness shortens the bridge's part by 0.6 s at p50 and 2.3 s at p95.
Part of the gain moves to the socket and config step, because T3 is still
finishing its start. The 15-second target is not met, and Railway alone exceeds
it. Its restore rose during the day, from 5.4 to 8.1 s in the morning to 15 to
25 s later. A brand-new VM's first restore took 12.2 s at the same hour, so the
rise follows provider load, not checkpoint depth. The bridge's own share is also
above 15 s at p95. Meeting the target needs a provider that keeps memory or
restores faster, which step 3 of the first experiment calls for. Launching T3
inside the preparation exec, which saves about 2 s, would also help.

One restore failed with Railway's "request may or may not have happened". No
sandbox was left behind, and a retry restored the same checkpoint. A sleep
requested just after a bridge restart, followed by a quick wake, left a
checkpoint the bridge no longer tracked. It was deleted by hand.

**Credentials and checkpoints.** A Railway checkpoint keeps the whole disk,
including `/workspace` and `/tmp`. With dummy markers and no scrub, the
checkpoint held the env file, `git-credentials` and Codex's `auth.json`. It also
held a Codex shell snapshot under `CODEX_HOME/shell_snapshots`, which records every
exported variable when a session starts. Before a checkpoint, the bridge now
adopts any refreshed Codex sign-in. It then removes those files, Codex's and
Claude Code's shell snapshots, and staged programs, and flushes. A failed
checkpoint puts the sign-ins back, and a wake rewrites them before T3 starts.
`VMBRIDGE_CHECKPOINT_SCRUB=0` turns this off for comparison. With the scrub on,
none of six dummy markers remained. After real Codex turns through the dev proxy,
the checkpoint contained neither the proxy key nor any marker. The search covered
`/workspace`, `/projects`, `/tmp`, `/root`, `/home`, `/etc`, `/var`, `/opt` and
`/srv`. The scrub covers known paths only. Secrets an agent writes into the
workspace or a transcript still need the allowlisted capture in Phase 2.

**Same thread and Codex session on a replacement sandbox.** Codex reached the dev
proxy through a model provider in `CODEX_HOME/config.toml`. The provider reads the
key from a dashboard variable through `env_http_headers`, so the file holds no
secret. VM Bridge does not manage that file yet. In turn 1, Codex appended a line
to the tracked `README`, created an untracked `pilot-notes.txt`, and was given a
codeword. The VM then slept, and a follow-up sent while it was asleep woke a new
sandbox.

| Check | Result |
|---|---|
| Sandbox | `e4c44968…` replaced by `0ab7f507…` |
| HEAD, branch, `git status`, diff hash | Identical (` M README`, `?? pilot-notes.txt`) |
| File hashes of `README` and `pilot-notes.txt` | Identical |
| Native Codex thread | `01a287c3…` for both turns. Its rollout file grew from 112,153 to 129,491 bytes, and no new rollout started. |
| Turn 2 reply | Recalled the codeword and read both edits from disk |

VM Bridge acknowledged the follow-up in 15 ms. T3 took it after 45.4 s, its first
event came at 45.9 s, and the turn completed at 59.9 s. Railway's restore was
24.7 s of the 41.5 s wake. Turn 1 completed in 19.0 s.

The branch passes type checking and all 87 test files, with 987 tests. Two new
lifecycle tests cover the scrub, and they fail with it off. One OpenCode test
leaves its development relay running, which holds a piped `bun test` open.
After this session, the pilot environment has no sandboxes. It keeps this
bridge's base checkpoint and the earlier one.

## Goal and scope

A developer starts a background thread in T3 and can close the client after the prompt is accepted. The thread gets its own Modal sandbox. Once a turn reaches a safe idle boundary, VM Bridge saves the workspace and releases the sandbox. Reopening the thread shows its history. A follow-up starts a new sandbox and continues the same task, including uncommitted edits.

Use the existing [Arboreal VM Bridge fork](https://github.com/ArborealMgmt/vmbridge) on an opt-in branch. Pilot one repository, one Codex harness, and one test operator with a separate bridge database and pairing. An unmodified T3 client is the target. Phase 0 must prove that the existing protocol can represent this flow before we commit to it. Existing projects, provider selection, Instabox harvesting, and interactive devboxes stay on their current code paths. Scheduled runs, OpenCode, child agents, live preview continuity, and a shared-worker service are outside the pilot. Reconcile the pilot with Cena’s deployed retirement changes before any later promotion.

## What to reuse

OpenInspect’s Modal launcher takes one of three image sources: a base image, a repository prebuild, or a session checkpoint. Its control plane persists prompts and results, and keeps checkpoint creation separate from retirement and recovery. Reuse that division and its test cases. Keep lifecycle coordination in the existing Bun service and SQLite. Prove the required calls with a pinned Modal JS SDK on Bun. If a required capability cannot run there, compare a narrow adapter to the existing Python launcher before selecting the integration. [Arboreal Modal launcher](https://github.com/ArborealMgmt/background-agents/blob/main/packages/modal-infra/src/sandbox/launch.py) · [Checkpoint and shutdown ADR](https://github.com/ArborealMgmt/background-agents/blob/main/docs/adr/0004-sandbox-checkpoint-and-shutdown.md)

In VM Bridge, `fleet.ts` normally reuses a project VM, `gateway/hub.ts` caches sleeping history, and `db.ts` ties thread and snapshot rows to VM deletion. A dedicated placement rule alone would still lose the thread when its guest is deleted. The pilot needs its own durable session identity and a proven restore path for T3 and Codex. See [the pinned VM Bridge source](https://github.com/ArborealMgmt/vmbridge/tree/54882601704e4fa94818fb901dc2fbe903ca4c27/apps/server/src).

## Phase 0. Prove the hard parts before adding placement

1. Run pinned T3 and Codex on a disposable Modal Sandbox. Exercise create, transport, capture, restore, and confirmed terminate through the adapter VM Bridge will call. Establish an authenticated gateway connection without a public, unauthenticated T3 port. With the existing paired T3 client, trace the actual RPC responses and projected state for acceptance before readiness, an intentionally delayed start past the client’s timeout, duplicate submission, reconnect, interrupted turn, and expired checkpoint. Verify that the user can see and act on each state. If a required state is missing, document the minimal client change and revise the pilot scope before building placement. Use a separate Modal app and dedicated pilot credentials.
2. Launch a real thread, make tracked and untracked test edits, and send a prompt using the approved proxy. At a completed turn, quiesce the harness, preserve the required state, terminate the sandbox, and restore into a different sandbox on the same paths. In the same paired T3 thread, verify the transcript, an actual follow-up through the same Codex session, and exact file contents and Git state. Determine which T3 and Codex state files are required and whether there is a supported export/import path. An archived transcript or a new thread is insufficient.
3. Try an explicit workspace directory checkpoint against the pinned Modal SDK. Verify the native session store is consistent after shutdown, including any SQLite WAL and agent subprocess state. If the mounted filesystem cannot be captured directly, prove an allowlisted export and restore. A full filesystem snapshot is a comparison only on a synthetic guest with dummy credentials. If same-thread restore, private transport, or clean credential isolation is unproven, stop before writing the placement path and report the blocker. [Modal snapshots](https://modal.com/docs/guide/sandbox-snapshots) · [Modal networking](https://modal.com/docs/guide/sandbox-networking)

Deliver a reproducible acceptance script and timings for launch, first agent event, capture, restore, and first follow-up event. Use a scratch repository before the isolated MaynardApp staging pilot.

## Phase 1. Add a dedicated session and placement path

- Add a project-scoped switch in the isolated bridge. Use the existing T3 launch path. Persist a logical session keyed by the client-visible thread, with a project, initial commit, harness, immutable image ID, current execution generation, provider sandbox ID, and checkpoint reference. Each checkpoint records the current branch and HEAD. Keep history and command receipts owned by the logical session. Audit VM-keyed foreign keys, cached projections, and reapers before reusing gateway code. Keep pilot lifecycles out of the legacy reapers.
- Pilot one outstanding prompt per session using the existing T3 command path. At capacity, return an explicit retryable response before accepting it. Persist accepted work before acknowledging it. Bind the client command ID and payload fingerprint to the logical session. Record a dispatch intent for its generation before forwarding, then reconcile against T3’s command or turn evidence after restart. A send with unknown outcome stays visible and requires explicit continuation if reconciliation cannot establish what ran. Defer a multi-prompt queue until the core flow works.
- Start and restore from the session’s pinned T3, Codex, and Node image. Preserve workspace-local installs and put reusable system dependencies in the prebuild. Document that system package mutations are outside the supported checkpoint boundary. Inject scoped pilot capabilities at boot and check T3 plus the selected harness before dispatch.

## Phase 2. Checkpoint, retire, and resume

- At a completed turn with an empty queue and no approvals or pending work, start with a five-minute idle grace for the pilot. Persist a shutdown intent for the active generation, close dispatch to it, flush transcript and workspace state, and verify the checkpoint. Retire the source sandbox only after a recoverable checkpoint exists. Release the next generation only after retirement is positively confirmed.
- Persist the provider runtime deadline independently of the idle timer. Choose an active-turn and unattended-approval budget, and reserve measured time for quiescing and capture before provider expiry. If a turn hangs or waits for approval past the budget, stop it at a bounded safe point, save a recovery checkpoint where possible, and mark the turn interrupted. Add periodic workspace recovery points if the preemption test shows a clean-boundary checkpoint leaves too much work at risk. Report the last verified checkpoint and the possible lost-work window if a hard kill precludes capture.
- Keep the Git branch/base, workspace state, and native agent state required by Phase 0. Keep upstream credentials in the bridge or proxy. Give the sandbox short-lived, generation-scoped capabilities and revoke them when dispatch closes for retirement. Scrub credential helpers, authenticated remote URLs, and temporary files at quiescence. Capture an explicit allowlist and test the contents of included files and transcripts as well as exclusions. Authorize checkpoint access per session, set an explicit pilot TTL, and surface expiry with a Git recovery path where available. The sandbox stays off the tailnet and receives no production credentials.
- Prove a recovery path for edits that never reached Git. Before releasing a sandbox, retain an independently recoverable, encrypted export of allowlisted workspace edits and the repository state needed to rebuild them. Give the export a documented retention window that outlasts the provider checkpoint. Verify write and restore before treating that copy as durable. Keep publishing the user’s branch a deliberate action. Show expiry and the latest available recovery point. If the required recovery copy fails, hold retirement while the source remains available and surface the failure.
- Use durable operation IDs and generation checks for retries, lost provider replies, and bridge restarts. Bound retry time and alert on ambiguous operations. Let an operator inspect and reconcile verified provider evidence. Keep replacement blocked while source retirement is uncertain, since revoking Git and proxy access alone does not prove the source stopped. If a turn was interrupted after dispatch, show it as interrupted and require explicit continuation. Filesystem restore cannot reverse a Git push or other external effects.

## Phase 3. Pilot gates and rollback

| Gate | Required evidence |
|---|---|
| Isolation | Two concurrent tasks on the same repo receive different sandbox IDs. Each sees only its own workspace and scoped credentials. |
| Seamless resume | With T3 closed, the task completes and the source terminates. Reopen the same thread and continue in a new sandbox with exact uncommitted edits, history, and native harness context. |
| Failure recovery | Crash the bridge after forwarding a prompt that appends to a test file. Exercise a client disconnect and restart during capture, then simulate lost termination responses, provider preemption, and rejected checkpoints. Verify one active generation, a visible receipt for accepted prompts, and at most one append. |
| Checkpoint expiry | Create tracked edits, untracked files, and an unpushed commit. Expire the Modal checkpoint and restore the exact workspace from the separate export. |
| Image and Git drift | Switch branches and install a workspace-local dependency. Publish a new default image while the task is stopped. Restore with the original image ID, the current branch and HEAD, and the saved dependency. |
| Unattended interruption | Close T3 after a turn starts. Make three uncommitted edits, then trigger an approval stall and separately a hung command. Verify capture and confirmed retirement before the deadline, then resume explicitly with all three edits. |
| Confidentiality | Attempt cross-session checkpoint access. Put dummy credential markers in the workspace, Git config, logs, included native session state and excluded paths. Inspect the complete checkpoint. Verify upstream credentials never reach the guest and that the retired generation’s capabilities cannot be reused. |
| Operations | Record launch-to-first-event and resume-to-first-event p50/p95, checkpoint duration, sandbox-minutes per task, and orphan sandbox count. Choose rollout latency and cost gates from the measured scratch baseline. |

Start at two concurrent tasks with a provider budget cap. Stop new Modal admissions with the pilot switch, drain active work, and leave saved sessions recoverable. Rollback preserves accepted prompts and checkpoint references until an operator can resume or export them. Keep the pilot isolated until the test gates pass and the implementation has independent review.

## Antigravity red-team disposition

AGY, using Gemini 4 Carbon on Ganesha, reviewed the first draft on 2026-12-18. It found four high-priority risks: stalled turns can outlive the capture window, credentials can land in included files, T3 might lack the required client states, and snapshot expiry can erase unpublished work. The revised plan adds a gate and acceptance test for each. AGY also flagged dispatch ambiguity, stuck retirement, image and Git drift, SDK compatibility, and VM-keyed deletion. Those are covered in the spike and failure tests.

The first pilot adopts AGY’s suggestion to defer a multi-prompt queue. For recovery, it uses a scoped encrypted export in place of AGY’s proposed automatic Git shadow refs, which would publish unreviewed workspace content. It keeps positive retirement confirmation before replacement and uses an operator reconciliation path for uncertain outcomes. Phase 0 limits full filesystem snapshot experiments to synthetic data while the checkpoint boundary is validated.

## Agent37 image pilot (December 2026)

Agent37 preserves the VM in memory on a normal pause. Over 30 cycles the
2 CPU / 4 GB pilot woke to ready in 4.1 s at p50 and 5.1 s at p95. Two
follow-ups reached T3 in 5.2 s and 5.5 s and retained the native Codex
thread and both edits. Those two samples do not establish a follow-up p95.
A memory resume also does not prove replacement recovery. Railway remains
the evidence for restoring onto a different VM. Treat a paused Agent37 VM
like a running machine for secrets. Never use a signed-in VM as a base.

The field build pins Node 24.20.0. A local bridge can set
`VMBRIDGE_BASE_SETUP_SCRIPT` to a trusted credential-free Bash script. The
bridge reads it on first use, runs it on the blank builder after stopping
T3, then syncs before snapshotting. A change to the contents invalidates the
base after restart. Existing VMs do not receive the extra tools. While the
base builds, new VMs can still start without the tools.

To exercise the same build path without setting up a dashboard, render the
field recipe in arboreal-ops under `scripts/vmbridge/agent37-field` and run

```sh
AGENT37_KEY_FILE=/path/to/private/pilot-key bun scripts/agent37-base-smoke.ts \
  /path/to/rendered-recipe.sh /path/to/agent37-field/probe.sh
```

This creates billable 4 CPU / 8 GB pilot resources. It runs the probe on a
fresh restore and again after a pause, then removes the VM and snapshot.
The probe must be safe to repeat and its output must be safe to log.
If interrupted, use the logged IDs to check for leftover resources.
