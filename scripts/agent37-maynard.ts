// Private, billable pilot. Never register this source-bearing snapshot as a shared fleet base.
// See arboreal-ops/scripts/vmbridge/agent37-field/maynard/README.md.
import { createHash } from "node:crypto";
import { join } from "node:path";
import { agent37Provider } from "../apps/server/src/providers/agent37.ts";
import { sizeOf, type Box } from "../apps/server/src/providers/index.ts";
import { baseSetupScript, prepareSnapshot } from "../apps/server/src/vm/bases.ts";
import { browserLayer } from "../apps/server/src/vm/maynard-browser.ts";
import { installAgy } from "../apps/server/src/vm/pools.ts";
import { check, runProgram, t3Port } from "../apps/server/src/vm/runtime.ts";
import { provideBranch, removeMachineBranches } from "./agent37-maynard-neon.ts";

const [action, arg, directory, source, revision] = process.argv.slice(2);
const keyFile = process.env.AGENT37_KEY_FILE;
if (!keyFile || !action || !arg) {
  throw new Error("Set AGENT37_KEY_FILE. Use build recipe.sh script-directory source.pack full-sha, restore snapshot-id|current [provided], remove-image snapshot-id or start/health/stop/discard sandbox-id (start sandbox-id [neon|provided|local]; discard sandbox-id keep-branch skips Neon cleanup).");
}
const driver = agent37Provider.open({ values: { apiKey: (await Bun.file(keyFile).text()).trim() } });
const managed: Record<string, string> = process.env.MAYNARD_REBUILD === "1" ? { owner: "cena-rebuild" } : {};
const restoredLabels = { purpose: "maynard-restore", ...managed };
const builderLabels = { purpose: "maynard-prebuild", ...managed };
async function result(id: string) {
  if (process.env.MAYNARD_RESULT_FILE) await Bun.write(process.env.MAYNARD_RESULT_FILE, id + "\n");
}
const input = {
  key: `maynard-${crypto.randomUUID().slice(0, 12)}`,
  size: sizeOf("agent37", "4x8"),
  labels: builderLabels,
  ports: [t3Port],
};
const log = (message: string) => console.log(new Date().toISOString(), message);
const path = "/opt/maynard-image";
const verify = (box: Box) => check(box, `bash ${path}/verify.sh`, "Checking the private image", 180_000);
const app = "/home/node/MaynardApp";
// MaynardApp's branchName(): wt-<hostname>-<sha256(worktree path)[:12]>. The host derives it from the
// sandbox ID (the guest's hostname) and never trusts a name the guest reports, so a guest cannot
// make the host renew, reveal or delete another sandbox's branch.
const machineFor = (id: string) => id.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24) || "host";
const branchFor = (id: string) => `wt-${machineFor(id)}-${createHash("sha256").update(app).digest("hex").slice(0, 12)}`;

/** The guest must name its branch as the host does, or discard would miss what the guest creates. */
async function checkBranchName(box: Box, id: string) {
  const name = branchFor(id);
  const guest = (await check(box, `maynard node -p "require('./scripts/development/lib/neon-dev-db').branchName(process.cwd())"`, "Naming the Neon branch"))
    .trim().split("\n").at(-1);
  if (guest !== name) throw new Error(`The guest names its branch ${guest}, expected ${name}.`);
  return name;
}

/** Creates the sandbox's Neon branch from the host and installs only its record, as the app user. */
async function installBranch(box: Box, id: string) {
  const record = await provideBranch(await checkBranchName(box, id), log);
  const staging = `/tmp/neon-record-${crypto.randomUUID()}.json`;
  await box.files.write(staging, JSON.stringify(record, null, 2) + "\n", { mode: 0o600 });
  await check(box, `maynard sh -c 'umask 077; mkdir -p .cache/maynard-session && cat > .cache/maynard-session/neon-dev-db.json' < ${staging}; status=$?; rm -f ${staging}; exit $status`,
    "Installing the Neon branch record");
}

/** Removes the installed key file. Processes already started keep their copy in the environment. */
async function removeKey(box: Box) {
  await check(box, "rm -rf /etc/maynard", "Removing the Neon key");
}

/**
 * Installs the host's maynard-dev Neon key where the image's `maynard` wrapper loads it, so the app
 * user's pnpm dev and db:* commands create this worktree's branch on demand. Only restored sandboxes
 * get it, after the image checks; never a builder or a snapshot this driver captures.
 */
async function installKey(box: Box) {
  const value = process.env.NEON_API_KEY?.trim();
  if (!value) return false;
  const staging = `/tmp/neon-key-${crypto.randomUUID()}`;
  await box.files.write(staging, value + "\n", { mode: 0o600 });
  await check(box, `install -d -o root -g node -m 750 /etc/maynard && install -o root -g node -m 640 ${staging} /etc/maynard/neon-api-key; status=$?; rm -f ${staging}; exit $status`,
    "Installing the Neon key");
  return true;
}

// A dev retry can create another branch while we destroy the sandbox. Automated
// rebuilds require both sweeps to succeed before they can promote an image.
async function discard(id: string, keepBranch = false) {
  const machine = machineFor(id);
  try {
    await removeMachineBranches(machine, log);
  } catch (error) {
    if (!keepBranch) throw new Error(`${(error as Error).message} Sandbox kept; retry, or pass keep-branch to discard it anyway.`);
    log(`Neon branch not removed (${(error as Error).message}); it expires on its own.`);
  }
  await driver.destroy(id);
  await removeMachineBranches(machine, log).catch(error => {
    if (managed.owner) throw error;
    log(`Second Neon sweep failed (${(error as Error).message}); any branch expires on its own.`);
  });
}

async function upload(box: Box, bytes: Uint8Array) {
  // Bound the retry cost of a lost exec response. Retrying a part overwrites the same bytes.
  const stride = 4 * 1024 * 1024;
  let cursor = 0;
  async function worker() {
    while (cursor < bytes.length) {
      const start = cursor;
      cursor += stride;
      const name = "/tmp/app-pack." + String(start / stride).padStart(3, "0");
      for (let retry = 0; ; retry++) {
        try {
          await box.files.write(name, bytes.subarray(start, start + stride), { mode: 0o600 });
          break;
        } catch (error) {
          if (retry >= 3) throw error;
          await Bun.sleep(3000 * (retry + 1));
        }
      }
    }
  }
  await Promise.all([worker(), worker()]);
}

if (action === "build") {
  if (!revision || !/^[0-9a-f]{40}$/.test(revision)) throw new Error("Expected the full MaynardApp commit after the Git pack.");
  if (!directory || !source || !driver.snapshot) throw new Error("Expected recipe, script directory and tracked Git pack.");
  const recipe = baseSetupScript(arg);
  const files: Record<string, string> = {};
  for (const name of ["maynard", "prebuild.sh", "warm.cjs", "local.sh", "verify.sh", "seal.sh", "health.cjs"]) {
    files[join(path, name)] = await Bun.file(join(directory, name)).text();
  }
  const bytes = await Bun.file(source).bytes();
  if (!recipe || Buffer.from(bytes.subarray(0, 4)).toString() !== "PACK") throw new Error("Invalid recipe or Git pack.");
  const digest = createHash("sha256").update(bytes).digest("hex");
  const box = await driver.create(input);
  log(`Builder ${box.id}`);
  try {
    await prepareSnapshot(box, "0.1.17", recipe);
    await check(box, installAgy, "Installing Antigravity", 150_000);
    await runProgram(box, browserLayer, "Installing the private preview browser", 360_000);
    await check(box, `install -d -m 755 ${path}`, "Creating the image directory");
    await box.files.write(files, { mode: 0o644 });
    await upload(box, bytes);
    // Agent37 can lose an exec response during a long build. Only poll a marker after launch.
    const state = "/var/log/maynard-build.log";
    await check(box, `umask 022; nohup setsid bash -c 'bash ${path}/prebuild.sh ${digest} ${revision} && echo SUCCESS || echo FAILED' >${state} 2>&1 </dev/null &`, "Starting prebuild");
    const deadline = Date.now() + 55 * 60_000;
    for (;;) {
      await Bun.sleep(30_000);
      const line = (await check(box, `tail -1 ${state}`, "Reading progress")).trim();
      if (line === "SUCCESS") break;
      if (line === "FAILED" || Date.now() >= deadline) {
        // The builder is credential-free and is destroyed below, so show why before it goes.
        log(`Prebuild log tail:\n${await check(box, `tail -40 ${state}`, "Reading the build log").catch(() => "(unavailable)")}`);
        throw new Error("Prebuild failed or timed out");
      }
      log("Prebuild in progress");
    }
    await check(box, `bash ${path}/seal.sh`, "Checking and sealing the builder", 240_000);
    const snapshot = await driver.snapshot(box);
    await result(snapshot);
    log(`Private snapshot ${snapshot}`);
  } finally {
    await driver.destroy(box.id);
  }
} else if (action === "restore") {
  if (directory !== undefined && directory !== "provided") throw new Error(`Unknown restore mode ${directory}; omit it or use provided.`);
  const image = arg === "current"
    ? (await Bun.file(process.env.MAYNARD_IMAGE_STATE ?? `${process.env.HOME}/agent37-669/state/images.json`).json()).current
    : arg;
  if (typeof image !== "string" || !/^[a-z0-9]{1,63}$/i.test(image)) throw new Error("Invalid private image ID.");
  const box = await driver.create({ ...input, labels: restoredLabels }, image);
  log(`Restore ${box.id}`);
  try {
    await verify(box);
    await checkBranchName(box, box.id);
    // `restore <snapshot> provided` keeps the key on the host for `start <id> provided`.
    if (directory === "provided") log("Verified. No Neon key installed; start it with provided or local.");
    else log(await installKey(box)
      ? "Verified. Installed the Neon key; the sandbox creates its own branch when dev or db:* first needs one."
      : "Verified. No NEON_API_KEY on the host, so the sandbox has no Neon key yet; start installs it.");
    await result(box.id);
    log(`Start dev with: bun scripts/agent37-maynard.ts start ${box.id}`);
  } catch (error) {
    await driver.destroy(box.id);
    throw error;
  }
} else if (["start", "health", "stop", "discard"].includes(action)) {
  const matches = await driver.list(restoredLabels);
  if (!matches.some(vm => vm.id === arg && vm.labels?.purpose === restoredLabels.purpose && (!managed.owner || vm.labels.owner === managed.owner))) {
    throw new Error("Expected a sandbox created by this pilot's restore command.");
  }
  if (action === "discard") {
    await discard(arg, directory === "keep-branch");
  } else {
    const box = await driver.connect(arg);
    if (action === "start") {
      // Default: the sandbox's own Neon key creates or renews its branch. `provided` creates the branch from
      // the host and installs only its record. `local` keeps the seeded local PostgreSQL.
      const mode = directory ?? "neon";
      if (!["neon", "provided", "local"].includes(mode)) throw new Error(`Unknown start mode ${mode}; use neon, provided or local.`);
      if (mode === "provided") {
        if (!process.env.NEON_API_KEY?.trim()) throw new Error("Set NEON_API_KEY on the host; provided mode creates the branch from the host.");
        await removeKey(box);
        await installBranch(box, arg);
      }
      if (mode === "neon" && !(await installKey(box))) {
        const present = await check(box, "test -s /etc/maynard/neon-api-key && echo yes || echo no", "Checking for a Neon key");
        if (present.trim() !== "yes") throw new Error("Set NEON_API_KEY on the host to install the sandbox's Neon key, or start with provided or local.");
      }
      await check(box, `umask 077; nohup setsid maynard bash ${path}/local.sh ${mode} >/var/log/maynard-dev.log 2>&1 </dev/null &`, "Launching dev");
      log("Launch requested. Check readiness with health. Guest log is /var/log/maynard-dev.log.");
    } else if (action === "stop") {
      // Tell the launcher first so a stop between its start attempts cannot start dev again.
      // pkill exits 1 when no launcher is running (stopped, or an image older than the trap).
      const launcher = `{ pkill -TERM -u node -f '^bash ${path}/local.sh '; test $? -le 1; }`;
      log(await check(box, `${launcher} && maynard node scripts/development/session.js stop dev`, "Stopping dev"));
    } else {
      log(await check(box, `maynard node ${path}/health.cjs`, "App probe"));
    }
  }
} else if (action === "sweep" && arg === "cena-rebuild" && managed.owner === arg) {
  // Called under the host rebuild lock. Manual restores share purpose but never owner.
  for (const labels of [builderLabels, restoredLabels]) {
    for (const vm of await driver.list(labels)) {
      if (vm.labels?.purpose !== labels.purpose || vm.labels?.owner !== arg) continue;
      log(`Cleaning up interrupted ${labels.purpose} ${vm.id}`);
      if (labels === restoredLabels) await discard(vm.id);
      else await driver.destroy(vm.id);
    }
  }
} else if (action === "remove-image") {
  await driver.deleteCheckpoint(arg);
} else {
  throw new Error("Unknown action");
}
