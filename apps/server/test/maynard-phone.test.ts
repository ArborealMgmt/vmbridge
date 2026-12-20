import { expect, test } from "bun:test";
import { phoneRequest } from "../src/bun/maynard-phone.ts";

const origin = "https://test.example.ts.net:32671";
const owner = "test@github";
const vm = "a0000000000b";
const select = "/_maynard/" + vm;
function route(path: string, extra = {}, method = "GET") {
  const headers = { host: "localhost", "x-forwarded-host": new URL(origin).host, "tailscale-user-login": owner, ...extra };
  return phoneRequest(new Request("http://localhost" + path, { headers, method }), origin, owner);
}
test("only the owner can select a MaynardApp sandbox and use its root", () => {
  expect(route(select)).toEqual({ id: vm, select: true });
  expect(route(select, { "tailscale-user-login": "" })).toBeUndefined();
  expect(route(select, { "tailscale-user-login": "other" })).toBeUndefined();
  expect(route(select, { host: "other" })).toBeUndefined();
  expect(route(select, { "x-forwarded-host": "" })).toBeUndefined();
  expect(route(select, { "x-forwarded-host": "other:32671" })).toBeUndefined();
  expect(route(select, { "x-forwarded-host": "test.example.ts.net" })).toBeUndefined();
  expect(route(select, { "tailscale-funnel-request": "?1" })).toBeUndefined();
  expect(route(select + "/api")).toBeUndefined();
  expect(route("/")).toBeUndefined();
  const cookie = "other=1; __Host-maynard-vm=" + vm;
  expect(route("/", { cookie })).toEqual({ id: vm, select: false });
  expect(route("//elsewhere", { cookie })).toBeUndefined();
  expect(route("/", { cookie, upgrade: "websocket" })).toBeUndefined();
  expect(route("/", { cookie, "sec-fetch-site": "cross-site" })).toBeUndefined();
  expect(route("/api", { cookie }, "POST")).toBeUndefined();
  expect(route("/api", { cookie, origin: "https://other" }, "POST")).toBeUndefined();
  expect(route("/api", { cookie, origin }, "POST")).toEqual({ id: vm, select: false });
});
