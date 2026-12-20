import { expect, test } from "bun:test";
import { maynardRelay } from "../src/bun/maynard-mcp.ts";

const tenant = "87ca0014-84a3-4639-afd6-0ef1711b355b";
const token = (oid = "owner") => "fixture." + Buffer.from(JSON.stringify({ oid, tid: tenant, scp: "Maynard.Access" })).toString("base64url") + ".test";
const params = { name: "example", arguments: { confirm: "operator-value", digest: "unchanged" } };
function call(path = "/mcp") {
  return new Request("http://localhost" + path, { method: "POST",
    headers: { authorization: "guest", "mcp-session-id": "guest" },
    body: JSON.stringify({ id: 7, jsonrpc: "2.0", method: "tools/call", params }) });
}
function fixture() {
  const state = { active: true, token: token(), user: "owner", fail: false };
  const calls: { method: string; params: unknown }[] = [];
  const upstream = async (url: string, init: RequestInit) => {
    expect(url).toBe("https://mcp.arboreal.app/mcp");
    expect(init.redirect).toBe("error");
    const headers = new Headers(init.headers);
    expect(headers.get("authorization")).toBe("Bearer " + state.token);
    expect(headers.get("mcp-session-id")).not.toBe("guest");
    if (init.method === "DELETE") return new Response(null);
    const body = JSON.parse(String(init.body));
    calls.push(body);
    if (body.method === "initialize") return Response.json({ id: body.id, result: {} }, { headers: { "mcp-session-id": "upstream" } });
    if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
    if (body.params.name === "whoami") return Response.json({ id: body.id, result: { structuredContent: {
      caller_kind: "user", tenant_id: tenant, oid: state.user, scopes: ["Maynard.Access"],
    } } });
    if (state.fail) return new Response("sensitive diagnostics", { status: 401 });
    return new Response('data: ' + JSON.stringify({ id: body.id, result: { content: [] } }) + '\n\n', { headers: { "content-type": "text/event-stream" } });
  };
  const relay = maynardRelay("owner", () => state.active, async () => state.token, upstream as unknown as typeof fetch);
  return { relay, state, calls };
}
test("Maynard checks the delegated identity, preserves confirmations, and never forwards guest headers", async () => {
  const { relay, state, calls } = fixture();
  const result = await relay.receive(call());
  expect(await result.json()).toEqual({ id: 7, jsonrpc: "2.0", result: { content: [] } });
  expect(calls.at(-1)?.params).toEqual(params);
  state.active = false;
  expect((await relay.receive(call())).status).toBe(403);
  await relay.close();
});
test("wrong identity, wrong route and unavailable grants cannot invoke tools", async () => {
  const { relay, state, calls } = fixture();
  expect((await relay.receive(call("/api"))).status).toBe(403);
  state.token = token("other");
  expect((await relay.receive(call())).status).toBe(503);
  expect(calls).toHaveLength(0);
  state.token = token();
  state.user = "other";
  expect((await relay.receive(call())).status).toBe(503);
  expect(calls.at(-1)?.params).toEqual({ name: "whoami", arguments: {} });
});
test("an upstream error never retries a write or leaks diagnostics", async () => {
  const { relay, state, calls } = fixture();
  state.fail = true;
  const result = await relay.receive(call());
  expect(result.status).toBe(503);
  expect(await result.text()).toBe("");
  expect(calls.filter(x => JSON.stringify(x.params) === JSON.stringify(params))).toHaveLength(1);
});
