// Live, billable. Builds a disposable credential-free base, restores it and probes it before and after sleep.
// AGENT37_KEY_FILE=... bun scripts/agent37-base-smoke.ts recipe.sh probe.sh
import { agent37Provider } from "../apps/server/src/providers/agent37.ts";
import { sizeOf, type Box } from "../apps/server/src/providers/index.ts";
import { baseSetupScript, prepareSnapshot } from "../apps/server/src/vm/bases.ts";
import { managedToolPath, runProgram, t3Port } from "../apps/server/src/vm/runtime.ts";

const [, , recipePath, probePath] = process.argv;
const keyFile = process.env.AGENT37_KEY_FILE;
if (!keyFile || !recipePath || !probePath) throw new Error("Set AGENT37_KEY_FILE and pass recipe.sh and probe.sh.");
const recipe = baseSetupScript(recipePath);
const probe = baseSetupScript(probePath);
if (!recipe || !probe) throw new Error("Both scripts are required.");
const driver = agent37Provider.open({ values: { apiKey: (await Bun.file(keyFile).text()).trim() } });
if (!driver.snapshot) throw new Error("Agent37 snapshots unavailable.");
const input = {
  key: `smoke-${crypto.randomUUID().slice(0, 12)}`,
  size: sizeOf("agent37", "4x8"),
  labels: { purpose: "base-smoke" },
  ports: [t3Port],
};
const path = `export PATH="${managedToolPath}:$PATH"\n`;
const started = Date.now();
const log = (message: string) => console.log(`[${Date.now() - started} ms] ${message}`);
let snapshot: string | undefined;
let box: Box | undefined;
try {
  box = await driver.create(input);
  log(`Builder ${box.id}`);
  await prepareSnapshot(box, "0.1.16", recipe);
  snapshot = await driver.snapshot(box);
  log(`Snapshot ${snapshot}`);
  await driver.destroy(box.id);
  box = undefined;
  const restored = { ...input, key: input.key + "-restore" };
  box = await driver.create(restored, snapshot);
  log(`Restored ${box.id}`);
  log(await runProgram(box, path + probe, "Restored base probe"));
  await driver.sleep(box);
  log("Paused");
  box = await driver.wake({ ...restored, sandboxId: box.id, checkpoint: null });
  log("Resumed");
  log(await runProgram(box, path + probe, "Resume probe"));
} finally {
  try {
    if (box) await driver.destroy(box.id);
  } finally {
    if (snapshot) await driver.deleteCheckpoint(snapshot);
  }
  log("Cleanup complete");
}
