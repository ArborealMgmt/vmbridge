// Host side of a sandbox's Neon dev database. By default the sandbox holds the maynard-dev key and
// makes its own branch; the host only deletes it on discard. In `start <id> provided` the key stays on
// the host and the sandbox receives only its own branch's record (MaynardApp's MAYNARD_NEON_PROVIDED
// mode). A new branch gets role passwords of its own, so that record opens no other branch.
const API = "https://console.neon.tech/api/v2";
// MaynardApp's maynard-dev project and the shape its neon-dev-db.js expects.
const PROJECT = process.env.MAYNARD_NEON_PROJECT_ID || "silent-thunder-71722636";
const DATABASE = "maynard";
const OWNER = "maynard_owner";
const WRITER = "dev_writer";
const TTL_DAYS = 2;
const BRANCH = /^wt-[a-z0-9-]+$/;
const BASE = /^base-\d{8}$/;

type Branch = { id: string; name: string; parent_id?: string; protected?: boolean };
export type NeonRecord = {
  project: string; branch: string; branchId: string; base: string | null; host: string; port: number;
  database: string; user: string; password: string; writer: string; writerPassword: string;
  expiresAt: string; updatedAt: string;
};

function key() {
  const value = process.env.NEON_API_KEY?.trim();
  if (!value) throw new Error("Set NEON_API_KEY on the host (the maynard-dev project key).");
  return value;
}

async function api<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(`${API}/projects/${PROJECT}${path}`, {
      method,
      headers: { Authorization: `Bearer ${key()}`, Accept: "application/json", "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
    // 423: another operation on the branch is still running.
    if (response.status === 423 && attempt < 30) { await Bun.sleep(1000); continue; }
    const text = await response.text();
    // Error bodies hold no secrets; response bodies may, so only errors are shown.
    if (!response.ok) throw new Error(`Neon ${method} ${path.replace(/\/reveal_password$/, "/…")}: HTTP ${response.status} ${text.slice(0, 200)}`);
    return (text ? JSON.parse(text) : {}) as T;
  }
}

async function settled() {
  for (let i = 0; i < 120; i++) {
    const { operations } = await api<{ operations: { status: string }[] }>("GET", "/operations?limit=30");
    if (!operations.some(operation => ["running", "scheduling"].includes(operation.status))) return;
    await Bun.sleep(1000);
  }
  throw new Error("Neon operations did not settle within 2 minutes.");
}

const expiry = () => new Date(Date.now() + TTL_DAYS * 86_400_000).toISOString().replace(/\.\d{3}Z$/, "Z");

/** Creates (or renews) branch `name` from the newest protected base and returns its record. */
export async function provideBranch(name: string, log: (message: string) => void): Promise<NeonRecord> {
  if (!BRANCH.test(name)) throw new Error(`Not a worktree branch name: ${name}`);
  const { branches } = await api<{ branches: Branch[] }>("GET", "/branches");
  const base = branches.filter(branch => BASE.test(branch.name) && branch.protected).sort((a, b) => b.name.localeCompare(a.name))[0];
  let branch = branches.find(candidate => candidate.name === name);
  const expiresAt = expiry();
  if (branch) {
    log(`Renewing Neon branch ${name}`);
    await api("PATCH", `/branches/${branch.id}`, { branch: { expires_at: expiresAt } });
  } else {
    if (!base) throw new Error(`Neon project ${PROJECT} has no protected base-YYYYMMDD branch.`);
    log(`Creating Neon branch ${name} from ${base.name}`);
    const created = await api<{ branch: Branch }>("POST", "/branches", {
      branch: { name, parent_id: base.id, expires_at: expiresAt },
      endpoints: [{ type: "read_write", autoscaling_limit_min_cu: 0.25, autoscaling_limit_max_cu: 2 }],
    });
    branch = created.branch;
  }
  await settled();
  const { roles } = await api<{ roles: { name: string }[] }>("GET", `/branches/${branch.id}/roles`);
  if (!roles.some(role => role.name === WRITER)) {
    await api("POST", `/branches/${branch.id}/roles`, { role: { name: WRITER } });
    await settled();
  }
  const { endpoints } = await api<{ endpoints: { host: string; type: string }[] }>("GET", `/branches/${branch.id}/endpoints`);
  const host = endpoints.find(endpoint => endpoint.type === "read_write")?.host;
  if (!host) throw new Error(`Neon branch ${name} has no read-write endpoint.`);
  const password = async (role: string) =>
    (await api<{ password: string }>("GET", `/branches/${branch!.id}/roles/${role}/reveal_password`)).password;
  const parent = branches.find(candidate => candidate.id === branch!.parent_id);
  return {
    project: PROJECT, branch: name, branchId: branch.id, base: parent?.name || base?.name || null,
    host, port: 5432, database: DATABASE, user: OWNER, password: await password(OWNER),
    writer: WRITER, writerPassword: await password(WRITER), expiresAt, updatedAt: new Date().toISOString(),
  };
}

/**
 * Deletes every worktree branch of one machine, `wt-<machine>-<12 hex>`: a sandbox holding the key can
 * create one per worktree. None is fine.
 */
export async function removeMachineBranches(machine: string, log: (message: string) => void) {
  if (!/^[a-z0-9-]{1,24}$/.test(machine)) throw new Error(`Not a machine name: ${machine}`);
  const pattern = new RegExp(`^wt-${machine.replace(/-/g, "\\-")}-[0-9a-f]{12}$`);
  const { branches } = await api<{ branches: Branch[] }>("GET", "/branches");
  const mine = branches.filter(branch => pattern.test(branch.name) && !branch.protected);
  if (!mine.length) { log(`No Neon branches for ${machine}`); return; }
  for (const branch of mine) {
    await api("DELETE", `/branches/${branch.id}`);
    log(`Deleted Neon branch ${branch.name}`);
  }
}
