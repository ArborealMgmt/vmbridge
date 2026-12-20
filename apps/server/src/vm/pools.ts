import { openSync, closeSync, constants, fstatSync, readFileSync } from "node:fs";
import type { ProviderId } from "@vmbridge/contracts";
import type { ServerConfig } from "../gateway/types.ts";
import type { Backend } from "./backend.ts";

const gateway = "https://ai-proxy.arboreal.app";
const agy = "/workspace/.vmbridge/tools/bin/agy";

export function usesPools(provider: string) {
  return provider === "agent37" && Boolean(process.env.VMBRIDGE_AGENT37_POOL_KEY_FILE);
}

export function poolKey(provider: ProviderId, path = process.env.VMBRIDGE_AGENT37_POOL_KEY_FILE) {
  if (provider !== "agent37" || !path) return;
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o077) || stat.size > 66) throw new Error("Expected a private Agent37 pool key file");
    const key = readFileSync(fd, "utf8").trim();
    if (!/^[0-9a-f]{64}$/.test(key)) throw new Error("Invalid Agent37 pool key");
    return key;
  } finally {
    closeSync(fd);
  }
}

export function poolCredentials(key: string) {
  return { poolKey: key, anthropicAuthToken: key, anthropicBaseUrl: gateway };
}

// Credential-free. Also used while building the private image.
export const installAgy = `(
set -eu
if [ "$(${agy} --version 2>/dev/null || true)" != 1.5.30 ]; then
  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' EXIT
  curl -fsSL --max-time 90 https://github.com/google-antigravity/antigravity-cli/releases/download/1.5.30/agy_cli_linux_x64.tar.gz -o "$tmp/agy.tar.gz"
  printf '%s  %s\\n' 716f4af3c71492cb6b42a71bce39cce7f861c301f6919ba5348c295adb036060 "$tmp/agy.tar.gz" | sha256sum -c - >/dev/null
  tar -xzf "$tmp/agy.tar.gz" -C "$tmp" antigravity
  install -D -m 0755 "$tmp/antigravity" ${agy}
  test "$(${agy} --version)" = 1.5.30
fi
) >&2`;

// Preserve user settings on connect. Older images still need the installer.
export const poolSetup = `(
set -eu
${installAgy}
python3 -I -B - <<'POOL_CONFIG'
import json, os, pathlib, tempfile, tomllib
agy_settings = pathlib.Path.home() / ".gemini/antigravity-cli/settings.json"
agy_settings.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
if not agy_settings.exists():
    with agy_settings.open("x") as f: json.dump({"modelProvider": "gemini"}, f)
p = pathlib.Path(os.environ["CODEX_HOME"]) / "config.toml"
p.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
if p.is_symlink(): raise SystemExit("Unexpected Codex config link")
old = p.read_text() if p.exists() else ""
data = tomllib.loads(old)
provider = """
[model_providers.cliproxyapi]
name = "CLIProxyAPI"
base_url = "${gateway}/v1"
wire_api = "responses"
env_key = "CLIPROXY_VM_KEY"
requires_openai_auth = false
supports_websockets = false
"""
if data.get("model_provider", "cliproxyapi") != "cliproxyapi":
    raise SystemExit("Existing Codex provider conflicts with pool")
expected = tomllib.loads(provider)["model_providers"]["cliproxyapi"]
new = old if "model_provider" in data else 'model_provider = "cliproxyapi"\\n' + old
if "cliproxyapi" not in data.get("model_providers", {}): new += provider
if tomllib.loads(new)["model_providers"]["cliproxyapi"] != expected:
    raise SystemExit("Existing Codex pool differs from managed settings")
if new != old:
    with tempfile.NamedTemporaryFile("w", dir=p.parent, delete=False) as f: f.write(new)
    os.replace(f.name, p)
POOL_CONFIG
) >&2`;

// Send API keys through T3's secret-aware settings RPC, never a command or a snapshot recipe.
export async function configurePools(backend: Pick<Backend, "call">, key: string, changed = true) {
  const profiles = [
    { driver: "codex", displayName: "Codex Pool" },
    { driver: "claudeAgent", displayName: "Claude Pool" },
    {
      driver: "antigravity", displayName: "Antigravity Pool",
      environment: [{ name: "GOOGLE_GEMINI_BASE_URL", value: gateway, sensitive: false }],
      config: { authMethod: "gemini-api-key", apiKey: key, binaryPath: agy },
    },
  ];
  const existing = changed ? [] : (await backend.call<ServerConfig>("server.getConfig", {})).providers ?? [];
  for (const profile of profiles) {
    if (existing.some((a) => a.instanceId === profile.driver && a.enabled && a.displayName === profile.displayName)) continue;
    try {
      await backend.call("server.updateSettings", {
        patch: {}, providerInstanceMutation: { operation: "upsert", instanceId: profile.driver, instance: { ...profile, enabled: true } },
      });
    } catch {
      throw new Error(`Could not configure ${profile.displayName} in Agent37 T3`);
    }
  }
  // The Gemini driver only discovers models after T3 opens an authenticated ACP session.
  // Trigger its native API-key flow. The config stream publishes the catalog as it arrives.
  const config = await backend.call<ServerConfig>("server.getConfig", {});
  const agyReport = config.providers?.find((entry) => entry.instanceId === "antigravity");
  if (agyReport?.status !== "ready" || !Array.isArray(agyReport.models) || !agyReport.models.length) {
    try {
      await backend.call("provider.auth.start", { instanceId: "antigravity" });
    } catch {
      throw new Error("Could not connect the Antigravity Pool in Agent37 T3");
    }
  }
}
