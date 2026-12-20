import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Box } from "../providers/types.ts";
import type { Backend } from "../vm/backend.ts";
import { root, runProgram, quote } from "../vm/runtime.ts";
import { peerChannel } from "./peer-channel.ts";

const endpoint = "https://mcp.arboreal.app/mcp";
const tenant = "87ca0014-84a3-4639-afd6-0ef1711b355b";
const protocolVersion = "2025-06-18";
const dir = root + "/maynard-mcp";
const program = dir + "/client.cjs";
const command = root + "/node/bin/node";
const execute = promisify(execFile);
let pending: Promise<string> | undefined;

// The trusted host helper handles delegated OAuth. Never initiate interactive login from a VM.
async function delegated(helper: string) {
  const { stdout } = await execute(helper, ["--min-validity-seconds", "300"], {
    env: { HOME: process.env.HOME, PATH: "/usr/bin:/bin", MAYNARD_NONINTERACTIVE: "1" },
    timeout: 30_000, maxBuffer: 32768,
  });
  return stdout.trim();
}
function grant() {
  return pending ??= delegated(process.env.VMBRIDGE_MAYNARD_MCP_HELPER!).finally(() => { pending = undefined; });
}

type Rpc = { jsonrpc: string; method: string; id?: number | string; params?: unknown };
type Result = { id: unknown; result?: any; error?: unknown };

// One upstream session per VM. Never accept a URL, headers, session ID or identity from the guest.
export function maynardRelay(oid: string, active: () => boolean, token = grant, send = fetch) {
  let serial = 0;
  let session = "";
  let verified = "";
  let opening: Promise<void> | undefined;
  let lastUse = Date.now();
  async function post(bearer: string, method: string, params: unknown, signal: AbortSignal) {
    if (!active() || signal.aborted) throw Error();
    const id = ++serial;
    const notice = method === "notifications/initialized";
    const response = await send(endpoint, {
      method: "POST", redirect: "error", signal,
      headers: { authorization: "Bearer " + bearer, accept: "application/json, text/event-stream",
        "content-type": "application/json", "mcp-protocol-version": protocolVersion,
        ...(session ? { "mcp-session-id": session } : {}) },
      body: JSON.stringify({ jsonrpc: "2.0", id: notice ? undefined : id, method, params }),
    });
    if (!response.ok) {
      if (response.status === 404 || response.status === 401) session = verified = "";
      throw Error();
    }
    if (method === "initialize") session = response.headers.get("mcp-session-id") ?? "";
    if (notice) { await response.body?.cancel(); return; }
    const raw = await response.text();
    const replies: Result[] = response.headers.get("content-type")?.includes("text/event-stream")
      ? raw.split(/\r?\n\r?\n/).map(event => event.split(/\r?\n/).filter(s => s.startsWith("data:"))
        .map(s => s.slice(5).trimStart()).join("\n")).filter(Boolean).map(s => JSON.parse(s))
      : [JSON.parse(raw)];
    const reply = replies.find(item => item.id === id);
    if (!reply) throw Error();
    return reply;
  }
  async function close() {
    const id = session, bearer = verified;
    session = verified = "";
    if (id && bearer) await send(endpoint, { method: "DELETE", redirect: "error",
      headers: { authorization: "Bearer " + bearer, "mcp-session-id": id, "mcp-protocol-version": protocolVersion },
      signal: AbortSignal.timeout(5000) }).then(r => r.body?.cancel()).catch(() => {});
  }
  async function connect(bearer: string) {
    const signal = AbortSignal.timeout(30000);
    if (!session) {
      const init = await post(bearer, "initialize", { protocolVersion, capabilities: {}, clientInfo: { name: "vmbridge", version: "1" } }, signal);
      if (!session || !init?.result) throw Error();
      await post(bearer, "notifications/initialized", {}, signal);
    }
    const check = await post(bearer, "tools/call", { name: "whoami", arguments: {} }, signal);
    const user = check?.result?.structuredContent;
    if (!active() || user?.caller_kind !== "user" || user.tenant_id !== tenant || user.oid !== oid ||
        !user.scopes?.includes("Maynard.Access")) throw Error();
    verified = bearer;
  }
  async function receive(req: Request) {
    if (!active() || req.method !== "POST" || new URL(req.url).pathname !== "/mcp") return new Response(null, { status: 403 });
    try {
      const rpc = await req.json() as Rpc;
      if (rpc.jsonrpc !== "2.0" || !["tools/list", "tools/call"].includes(rpc.method)) return new Response(null, { status: 400 });
      lastUse = Date.now();
      const bearer = await token();
      // Preflight only. The production server independently validates the token on every call.
      const claims = JSON.parse(Buffer.from(bearer.split(".")[1]!, "base64url").toString());
      if (!oid || claims.oid !== oid || claims.tid !== tenant || !claims.scp?.split(" ").includes("Maynard.Access")) throw Error();
      if (verified !== bearer || !session) {
        await (opening ??= connect(bearer).finally(() => { opening = undefined; }));
      }
      if (verified !== bearer || !session) throw Error();
      lastUse = Date.now();
      const answer = await post(bearer, rpc.method, rpc.params, AbortSignal.any([req.signal, AbortSignal.timeout(240000)]));
      return Response.json({ jsonrpc: "2.0", id: rpc.id, result: answer?.result, error: answer?.error });
    } catch {
      // Never replay a failed call, including on token/session expiry. Never return upstream diagnostics.
      return new Response(null, { status: 503 });
    }
  }
  return { receive, close, idle: () => Date.now() - lastUse > 300000 };
}

// T3 launches this adapter on stdio. The Unix socket is in a root-only directory.
// The app, unprivileged browser and public network cannot reach it.
export const adapter = String.raw`
const http = require("node:http");
const lines = require("node:readline").createInterface({input:process.stdin});
const reply = obj => process.stdout.write(JSON.stringify(obj) + "\n");
lines.on("line", line => {
  const {id, method, params} = JSON.parse(line);
  if (id == null) return;
  const ok = result => reply({jsonrpc:"2.0", id, result});
  if (method === "initialize") return ok({protocolVersion:"2025-06-18", capabilities:{tools:{}}, serverInfo:{name:"maynard",version:"1"}});
  if (method === "ping") return ok({});
  if (!["tools/list","tools/call"].includes(method)) return reply({jsonrpc:"2.0",id,error:{code:-32601,message:"Method not supported"}});
  let done = false;
  function fail() {
    if (!done) reply({jsonrpc:"2.0",id,error:{code:-32000,message:"Maynard connection unavailable. Check the bridge sign-in and verify the outcome before repeating any action."}});
    done = true;
  }
  const req = http.request({socketPath:__dirname+"/relay.sock",method:"POST",path:"/mcp",
    headers:{host:"127.0.0.1:1","content-type":"application/json"},agent:false}, res => {
    let data = "";
    res.setEncoding("utf8");
    res.on("error",fail).on("data",chunk => data+=chunk).on("end",()=>{
      if (res.statusCode !== 200) return fail();
      try { if (!done) reply(JSON.parse(data)); done = true; } catch { fail(); }
    });
  });
  req.on("error",fail);
  req.end(JSON.stringify({jsonrpc:"2.0",id,method,params}));
});
`;

export async function installMcp(box: Box, backend: Backend, oid: string, lifetime: AbortController, allowed: () => boolean) {
  await runProgram(box, `umask 077
install -d -m 700 ${dir}
tmp=$(mktemp ${dir}/client.XXXXXXXX)
printf '%s' ${quote(adapter)} > "$tmp"
mv -fT "$tmp" ${program}`, "Preparing Maynard MCP");
  lifetime.signal.throwIfAborted();
  const relay = maynardRelay(oid, () => !lifetime.signal.aborted && allowed());
  const cleanup = setInterval(() => { if (relay.idle()) void relay.close(); }, 60000);
  lifetime.signal.addEventListener("abort", () => { clearInterval(cleanup); void relay.close(); }, { once: true });
  // A media tunnel can drop while T3 stays connected. Replace only the transport.
  // Never replay an outstanding tool call. Port 1 is a synthetic Host for the Unix socket.
  async function listen() {
    if (lifetime.signal.aborted) return;
    const channel = new AbortController();
    const stop = () => channel.abort();
    lifetime.signal.addEventListener("abort", stop, { once: true });
    channel.signal.addEventListener("abort", () => {
      lifetime.signal.removeEventListener("abort", stop);
      if (!lifetime.signal.aborted) setTimeout(() => void listen().catch(() => {}), 10000).unref();
    }, { once: true });
    try {
      await peerChannel(box, backend, { port: 1, privateSocket: true, receive: relay.receive }, channel);
    } catch (error) {
      channel.abort();
      throw error;
    }
  }
  await listen();
  const config = await backend.call<{settings?:{mcpServers?:Record<string, {transport?:{command?:string;args?:string[]}}>}}>("server.getConfig", {});
  const existing = config.settings?.mcpServers?.maynard;
  if (existing) {
    if (existing.transport?.command !== command || existing.transport.args?.[0] !== program) throw Error("Existing Maynard connector");
    return;
  }
  await backend.call("server.updateSettings", { patch: { mcpGatewayEnabled: true, mcpServers: {
    maynard: { enabled: true, transport: { type: "stdio", command, args: [program], env: [] } },
  } } });
}
