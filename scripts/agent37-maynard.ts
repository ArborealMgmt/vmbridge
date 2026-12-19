// Private, billable pilot. Never register this source-bearing snapshot as a shared fleet base.
// See arboreal-ops/scripts/vmbridge/agent37-field/maynard/README.md.
import { createHash } from "node:crypto";
import { join } from "node:path";
import { agent37Provider } from "../apps/server/src/providers/agent37.ts";
import { sizeOf, type Box } from "../apps/server/src/providers/index.ts";
import { baseSetupScript, prepareSnapshot } from "../apps/server/src/vm/bases.ts";
import { check, t3Port } from "../apps/server/src/vm/runtime.ts";
import { provideBranch, removeBranch } from "./agent37-maynard-neon.ts";

const [action, arg, directory, source] = process.argv.slice(2);
const keyFile = process.env.AGENT37_KEY_FILE;
if (!keyFile || !action || !arg) {
  throw new Error("Set AGENT37_KEY_FILE. Use build recipe.sh script-directory source.pack, restore/remove-image snapshot-id or start/health/stop/discard sandbox-id.");
}
const driver = agent37Provider.open({ values: { apiKey: (await Bun.file(keyFile).text()).trim() } });
const restoredLabels = { purpose: "maynard-restore" };
const input = {
  key: `maynard-${crypto.randomUUID().slice(0, 12)}`,
  size: sizeOf("agent37", "4x8"),
  labels: { purpose: "maynard-prebuild" },
  ports: [t3Port],
};
const log = (message: string) => console.log(new Date().toISOString(), message);
const path = "/opt/maynard-image";
const verify = (box: Box) => check(box, `bash ${path}/verify.sh`, "Checking the private image", 180_000);
const app = "/home/node/MaynardApp";
// The guest's own name for its worktree branch (wt-<hostname>-<worktree id>), so the record matches.
const branchOf = async (box: Box) =>
  (await check(box, `maynard node -p "require('./scripts/development/lib/neon-dev-db').branchName(process.cwd())"`, "Naming the Neon branch"))
    .trim().split("\n").at(-1)!;

/** Creates the sandbox's Neon branch from the host and installs only its record, as the app user. */
async function installBranch(box: Box) {
  const record = await provideBranch(await branchOf(box), log);
  const staging = `/tmp/neon-record-${crypto.randomUUID()}.json`;
  await box.files.write(staging, JSON.stringify(record, null, 2) + "\n", { mode: 0o600 });
  await check(box, `maynard mkdir -p .cache/maynard-session && install -o node -g node -m 600 ${staging} ${app}/.cache/maynard-session/neon-dev-db.json; status=$?; rm -f ${staging}; exit $status`,
    "Installing the Neon branch record");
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
    await prepareSnapshot(box, "0.1.16", recipe);
    await check(box, `install -d -m 755 ${path}`, "Creating the image directory");
    await box.files.write(files, { mode: 0o644 });
    await upload(box, bytes);
    // Agent37 can lose an exec response during a long build. Only poll a marker after launch.
    const state = "/var/log/maynard-build.log";
    await check(box, `umask 022; nohup setsid bash -c 'bash ${path}/prebuild.sh ${digest} && echo SUCCESS || echo FAILED' >${state} 2>&1 </dev/null &`, "Starting prebuild");
    const deadline = Date.now() + 55 * 60_000;
    for (;;) {
      await Bun.sleep(30_000);
      const line = (await check(box, `tail -1 ${state}`, "Reading progress")).trim();
      if (line === "SUCCESS") break;
      if (line === "FAILED" || Date.now() >= deadline) throw new Error("Prebuild failed or timed out");
      log("Prebuild in progress");
    }
    await check(box, `bash ${path}/seal.sh`, "Checking and sealing the builder", 240_000);
    log(`Private snapshot ${await driver.snapshot(box)}`);
  } finally {
    await driver.destroy(box.id);
  }
} else if (action === "restore") {
  const box = await driver.create({ ...input, labels: restoredLabels }, arg);
  log(`Restore ${box.id}`);
  try {
    await verify(box);
    log(`Verified. Start with: bun scripts/agent37-maynard.ts start ${box.id}`);
  } catch (error) {
    await driver.destroy(box.id);
    throw error;
  }
} else if (["start", "health", "stop", "discard"].includes(action)) {
  const matches = await driver.list(restoredLabels);
  if (!matches.some(vm => vm.id === arg && vm.labels?.purpose === restoredLabels.purpose)) {
    throw new Error("Expected a sandbox created by this pilot's restore command.");
  }
  if (action === "discard") {
    // Delete the branch first; if the guest cannot name it, the branch expires within two days.
    try {
      await removeBranch(await branchOf(await driver.connect(arg)), log);
    } catch (error) {
      log(`Neon branch not removed (${(error as Error).message}); it expires on its own.`);
    }
    await driver.destroy(arg);
  } else {
    const box = await driver.connect(arg);
    if (action === "start") {
      // `start <id> local` keeps the seeded local PostgreSQL; the default is a Neon branch.
      const mode = directory === "local" ? "local" : "neon";
      if (mode === "neon") await installBranch(box);
      await check(box, `umask 077; nohup setsid maynard bash ${path}/local.sh ${mode} >/var/log/maynard-dev.log 2>&1 </dev/null &`, "Launching dev");
      log("Launch requested. Check readiness with health. Guest log is /var/log/maynard-dev.log.");
    } else if (action === "stop") {
      // Tell the launcher first so a stop between its two start attempts cannot start dev again.
      const launcher = `pkill -TERM -u node -f '^bash ${path}/local.sh ' || true`;
      log(await check(box, `${launcher}; maynard node scripts/development/session.js stop dev`, "Stopping dev"));
    } else {
      log(await check(box, `maynard node ${path}/health.cjs`, "App probe"));
    }
  }
} else if (action === "remove-image") {
  await driver.deleteCheckpoint(arg);
} else {
  throw new Error("Unknown action");
}
