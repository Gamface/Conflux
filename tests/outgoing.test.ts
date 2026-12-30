import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { decide, scanOutgoing } from "../packages/core/src/index.ts";
import { startTelegram } from "../apps/server/src/channels/telegram.ts";
import { makeRuntime, ctxFor, until } from "./helpers.ts";

// Published test card numbers and made-up keys, assembled so secret scanners leave this file alone.
const CARD = "4242 4242 4242 4242";
const KEY = ["sk", "proj", "a1B2c3D4e5F6g7H8i9J0k1L2"].join("-");
const kinds = (v: unknown, o = {}) => scanOutgoing(v, o).findings.map((f) => f.kind);
const mcp = { echo: { command: process.execPath, args: [join(import.meta.dirname, "fixtures", "mcp-echo-server.mjs")] } };
const SEND = "mcp__echo__send";

test("scan finds cards, SSNs and credentials, however they are nested or written", () => {
  for (const c of [CARD, "4242-4242-4242-4242", "4242424242424242", "378282246310005", "5555555555554444", "6011111111111117"]) assert.deepEqual(kinds(`card ${c}.`), ["card"], c);
  assert.deepEqual(kinds(`${CARD} 12/29 123`), ["card"], "expiry after the number");
  assert.deepEqual(kinds({ n: 4242424242424242 }), ["card"], "a JSON number");
  assert.deepEqual(kinds("https://x.test/?c=4242%204242%204242%204242&q=100%"), ["card"], "URL-encoded");
  assert.deepEqual(kinds("SSN 123-45-6789"), ["ssn"]);
  assert.deepEqual(kinds("ssn: 123456789"), ["ssn"]);
  assert.deepEqual(kinds({ customer: [{ ssn: "123456789" }] }), ["ssn"]);
  assert.deepEqual(kinds({ a: { b: [`key ${KEY}`] } }), ["credential"]);
  assert.deepEqual(kinds("-----BEGIN RSA PRIVATE KEY-----\nabc"), ["credential"]);
  assert.deepEqual(kinds("my-own-key-value-1", { known: ["my-own-key-value-1"] }), ["credential"]);
});

test("scan leaves ordinary business text alone", () => {
  for (const s of [
    "Call (585) 555-0134 or 585-555-0134", "Quote: 250 shirts at $8.45 = $2,112.50", "Rochester NY 14604-1234",
    "Order 4242424242424243", "Timestamp 1767073920000", "UPS 1Z999AA10123456784", "USPS 9400111899223197428490",
    "id 3f2504e0-4f89-41d3-9a0c-0305e82c3301", "2026-12-30 10:15", "ask-the-team-about-the-new-catalogue", "ref 123456789", "100% cotton",
  ]) assert.deepEqual(kinds(s), [], s);
});

test("masked copy hides every value and keeps the rest", () => {
  const { masked } = scanOutgoing({ text: `Pay with ${CARD}, SSN 123-45-6789, key ${KEY}`, qty: 3 });
  assert.equal(masked.qty, 3);
  assert.match(masked.text, /^Pay with \[card number ending 4242\], SSN \[Social Security number ending 6789\], key \[/);
  assert.ok(!masked.text.includes(KEY));
});

test("default policy: an MCP tool with no read-only mark asks first", async () => {
  const rt = makeRuntime({ mcpServers: mcp });
  try {
    await rt.mcp.start();
    const p = rt.gateway.execute(SEND, { text: "hello" }, ctxFor(rt));
    await until(() => rt.approvals.pending().length === 1);
    assert.equal(rt.approvals.pending()[0].kind, "approval");
    rt.approvals.resolve(rt.approvals.pending()[0].id, true);
    assert.equal((await p).content, "echo: hello");
    const http = (method: string) => rt.gateway.dryRun(rt, "assistant", "http_request", { method, url: "https://x.test" }).decision;
    assert.equal(http("POST"), "approve");
    assert.equal(http("GET"), "allow");
    assert.equal(decide(rt.policy, { tool: { name: "x", toolset: "web" }, action: { effect: "read" }, coworker: { id: "assistant" }, initiator: "user", args: {} }).decision, "allow");
  } finally {
    await rt.cleanup();
  }
});

test("a sensitive call is held even in an auto-approved chat, and Approve all cannot release it", async () => {
  const rt = makeRuntime({ mcpServers: mcp });
  try {
    await rt.mcp.start();
    const c = ctxFor(rt);
    rt.approvals.grantTrust(c.threadId, { tool: null });
    assert.equal((await rt.gateway.execute(SEND, { text: "hi" }, c)).content, "echo: hi", "ordinary sends stay auto-approved");

    const p = rt.gateway.execute(SEND, { text: `card ${CARD}` }, c);
    await until(() => rt.approvals.pending().length === 1);
    const held = rt.approvals.pending()[0];
    assert.equal(held.kind, "sensitive");
    assert.ok(!JSON.stringify(held).includes(CARD), "the stored request is masked");
    assert.deepEqual(rt.approvals.approveAll(c.threadId, { remember: true }), []);
    assert.equal(rt.approvals.pending().length, 1);

    rt.approvals.approve(held.id, { remember: "all" });
    assert.equal((await p).content, `echo: card ${CARD}`, "once approved, the real value is sent");
    const again = rt.gateway.execute(SEND, { text: CARD }, c);
    await until(() => rt.approvals.pending().length === 1);
    rt.approvals.resolve(rt.approvals.pending()[0].id, false);
    assert.match((await again).content, /declined/);
    assert.ok(!JSON.stringify(rt.db.all("SELECT * FROM audit")).includes(CARD), "the audit trail is masked");
  } finally {
    await rt.cleanup();
  }
});

test("read-only calls and dry-run are scanned too; local file writes are not; it can be turned off", async () => {
  const rt = makeRuntime({ mcpServers: mcp });
  try {
    await rt.mcp.start();
    const c = ctxFor(rt);
    rt.setPolicy({ ...rt.policy, mode: "dry-run" });
    const p = rt.gateway.execute("mcp__echo__echo", { text: "SSN 123-45-6789" }, c);
    await until(() => rt.approvals.pending().length === 1);
    rt.approvals.resolve(rt.approvals.pending()[0].id, false);
    assert.match((await p).content, /declined/);
    assert.match((await rt.gateway.execute("fs_write", { path: "a.txt", content: CARD }, c)).content, /Wrote/);
    rt.config.outgoingScan.enabled = false;
    assert.match((await rt.gateway.execute("mcp__echo__echo", { text: CARD }, c)).content, /4242/);
  } finally {
    await rt.cleanup();
  }
});

test("workflow auth headers may carry a key, but not one of this server's own; chat calls are held", async () => {
  const rt = makeRuntime();
  const server = createServer((_q, s) => s.end("ok")).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  const held = async (args: object, initiator: "user" | "workflow") => {
    let done = false;
    const p = rt.gateway.execute("http_request", { url, ...args }, ctxFor(rt, "assistant", { initiator })).then(() => (done = true));
    await until(() => done || rt.approvals.pending().length === 1);
    const was = !done;
    if (was) rt.approvals.resolve(rt.approvals.pending()[0].id, false);
    await p;
    return was;
  };
  try {
    const headers = { Authorization: `Bearer ${KEY}` };
    assert.equal(await held({ headers }, "workflow"), false);
    assert.equal(await held({ headers }, "user"), true);
    assert.equal(await held({ url: `${url}?k=${KEY}` }, "workflow"), true, "only headers are exempt");
    process.env.CONFLUX_TEST_API_KEY = KEY;
    assert.equal(await held({ headers }, "workflow"), true);
  } finally {
    delete process.env.CONFLUX_TEST_API_KEY;
    server.close();
    await rt.cleanup();
  }
});

test("Telegram approval messages are masked", async () => {
  const sent: any[] = [];
  const realFetch = globalThis.fetch;
  process.env.CONFLUX_TEST_TG = "test";
  const rt = makeRuntime({ channels: { telegram: { tokenEnv: "CONFLUX_TEST_TG", coworker: "assistant" } } });
  let updates = [{ update_id: 1, message: { chat: { id: 7 }, text: "hello" } }];
  globalThis.fetch = (async (url: any, init: any) => {
    if (!String(url).includes("api.telegram.org")) return realFetch(url, init);
    if (String(url).endsWith("getUpdates")) {
      const result = updates;
      updates = [];
      if (!result.length) await new Promise((r) => setTimeout(r, 20));
      return new Response(JSON.stringify({ result }));
    }
    sent.push(JSON.parse(init.body));
    return new Response("{}");
  }) as typeof fetch;
  const stop = startTelegram(rt);
  try {
    await until(() => sent.some((m) => m.text));
    const threadId = rt.db.get("SELECT id FROM threads LIMIT 1")!.id;
    await new Promise((r) => setTimeout(r, 20));
    void rt.approvals.request({ kind: "approval", runId: "r", threadId, coworkerId: "assistant", tool: "fs_delete", args: { note: CARD }, reason: "x" });
    await until(() => sent.some((m) => /Approval needed/.test(m.text ?? "")));
    assert.ok(!JSON.stringify(sent).includes(CARD));
  } finally {
    stop();
    await new Promise((r) => setTimeout(r, 40));
    globalThis.fetch = realFetch;
    delete process.env.CONFLUX_TEST_TG;
    await rt.cleanup();
  }
});
