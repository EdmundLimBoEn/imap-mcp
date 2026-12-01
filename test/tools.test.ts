import { RequestLimits } from "../src/limits.js";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildServer } from "../src/tools.js";
import type { MailBackend } from "../src/backend.js";
import { cfg } from "./helpers.js";

const mock = (): MailBackend => ({
  listFolders: vi.fn(async () => [{ path: "INBOX" }, { path: "Drafts", specialUse: "\\Drafts" }]),
  search: vi.fn(async () => [{ uid: 7, uidValidity: "123", subject: "hi", seen: false }]),
  read: vi.fn(async (_a, _f, uid, uidValidity, max) => ({
    uid, uidValidity, subject: "hi", seen: false, body: "x".repeat(max), truncated: true,
    attachments: [{ filename: "a.pdf", contentType: "application/pdf", size: 10 }],
  })),
  setSeen: vi.fn(async () => {}),
  smtpSend: vi.fn(async (_a, envelope) => ({ messageId: "<m1@example.com>", accepted: envelope.to, rejected: [], rejectionDetails: [] })),
  appendSent: vi.fn(async () => ({ folder: "Sent" })),
});

async function connect(c = cfg(), b = mock(), limits = new RequestLimits()) {
  const server = buildServer(c, b, limits);
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: "t", version: "1" });
  await client.connect(ct);
  return { client, b };
}
const parse = (r: any) => JSON.parse(r.content[0].text);

describe("tools", () => {
  let ctx: Awaited<ReturnType<typeof connect>>;
  beforeEach(async () => { ctx = await connect(cfg({ MAX_BODY_CHARS: "50" })); });

  it("gate off: no send_message tool", async () => {
    const names = (await ctx.client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual(["list_accounts", "list_folders", "list_messages", "mark_read", "mark_unread", "read_message", "search"]);
  });
  it("README describes the default tools without claiming read-only access", async () => {
    const names = (await ctx.client.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["read_message", "search", "mark_read", "mark_unread"]));
    expect(names).not.toContain("send_message");

    const intro = readFileSync(new URL("../README.md", import.meta.url), "utf8").split("## Tools")[0];
    expect(intro).not.toMatch(/read[ -]only by default/i);
    expect(intro).toMatch(/default[^\n]*reading[^\n]*searching[^\n]*read-status changes/i);
    expect(intro).toMatch(/sending is off unless you set `SMTP_ENABLED=true`/i);
  });
  it("gate on: send_message registered", async () => {
    const { client } = await connect(cfg({ SMTP_ENABLED: "true" }));
    expect((await client.listTools()).tools.map((t) => t.name)).toContain("send_message");
  });
  it("read-only mode hides mark and send tools even when SMTP is enabled", async () => {
    const { client, b } = await connect(cfg({ IMAP_READ_ONLY: "true", SMTP_ENABLED: "true" }));
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual(["list_accounts", "list_folders", "list_messages", "read_message", "search"]);
    for (const name of ["mark_read", "mark_unread", "send_message"]) {
      const r: any = await client.callTool({ name, arguments: {
        account: "work", uid: 7, uidValidity: "123", uids: [7],
        to: ["a@example.com"], subject: "s", body: "b",
      } });
      expect(r.isError).toBe(true);
    }
    expect(b.setSeen).not.toHaveBeenCalled();
    expect(b.smtpSend).not.toHaveBeenCalled();
    expect(b.appendSent).not.toHaveBeenCalled();
  });
  it("read-only mode still lists, searches and reads", async () => {
    const { client, b } = await connect(cfg({ IMAP_READ_ONLY: "true", MAX_BODY_CHARS: "50" }));
    expect(parse(await client.callTool({ name: "list_accounts", arguments: {} }))).toEqual([
      { name: "work", address: "work@example.com" },
      { name: "personal", address: "me@example.org" },
    ]);
    await client.callTool({ name: "list_folders", arguments: { account: "work" } });
    await client.callTool({ name: "list_messages", arguments: { account: "work" } });
    await client.callTool({ name: "search", arguments: { account: "work", subject: "hi" } });
    const m = parse(await client.callTool({ name: "read_message", arguments: { account: "work", uidValidity: "123", uid: 7 } }));
    expect(m.body.length).toBe(50);
    expect(b.listFolders).toHaveBeenCalledOnce();
    expect(b.search).toHaveBeenCalledTimes(2);
    expect(b.read).toHaveBeenCalledOnce();
    expect(b.setSeen).not.toHaveBeenCalled();
  });
  it("README documents the IMAP_READ_ONLY gate", async () => {
    const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
    const intro = readme.split("## Tools")[0];
    expect(intro).toMatch(/Set `IMAP_READ_ONLY=true` to also hide `mark_read`, `mark_unread`, and `send_message`/);
    expect(readme).toMatch(/\| `IMAP_READ_ONLY` \| no \| `false` \|/);
  });
  it("send_message sends then appends the same raw message to Sent, with threading headers", async () => {
    const { client, b } = await connect(cfg({ SMTP_ENABLED: "true" }));
    const r = parse(await client.callTool({ name: "send_message", arguments: {
      account: "work", to: ["a@example.com"], cc: ["c@example.com"], subject: "Re: hi", body: "yo", in_reply_to: "<orig@example.com>" } }));
    expect(r).toMatchObject({ status: "submitted", accepted: ["a@example.com", "c@example.com"], rejected: [], retryable: [], sent: true, messageId: "<m1@example.com>", sentCopy: { saved: true, folder: "Sent" } });
    const [, env, raw] = (b.smtpSend as any).mock.calls[0];
    expect(env).toEqual({ from: "work@example.com", to: ["a@example.com", "c@example.com"] });
    const text = raw.toString();
    expect(text).toMatch(/^In-Reply-To: <orig@example.com>$/m);
    expect(text).toMatch(/^References: <orig@example.com>$/m);
    expect((b.appendSent as any).mock.calls[0][1]).toBe(raw);
  });
  it.each([false, true])("reports partial submission even when Sent copying fails: %s", async (copyFails) => {
    const { client, b } = await connect(cfg({ SMTP_ENABLED: "true" }));
    const outcomes = {
      messageId: "<partial@example.com>", accepted: ["a@example.com"],
      rejected: ["temp@example.com", "gone@example.com", "unknown@example.com"],
      rejectionDetails: [
        { recipient: "temp@example.com", responseCode: 450 },
        { recipient: "gone@example.com", responseCode: 550 },
        { recipient: "unknown@example.com" },
      ],
    };
    vi.mocked(b.smtpSend).mockResolvedValue(outcomes);
    if (copyFails) vi.mocked(b.appendSent).mockRejectedValue(new Error("copy failed"));
    const result = await client.callTool({ name: "send_message", arguments: {
      account: "work", to: ["a@example.com"], cc: outcomes.rejected, subject: "s", body: "b",
    } });
    expect(result.isError).not.toBe(true);
    expect(parse(result)).toEqual({
      ...outcomes, sent: false, status: "partial_submission", retryable: ["temp@example.com"],
      sentCopy: copyFails ? { saved: false, error: "copy failed" } : { saved: true, folder: "Sent" },
    });
    expect(b.smtpSend).toHaveBeenCalledTimes(1);
    expect(b.appendSent).toHaveBeenCalledTimes(1);
  });
  it("does not save a Sent copy when SMTP rejects the submission", async () => {
    const { client, b } = await connect(cfg({ SMTP_ENABLED: "true" }));
    vi.mocked(b.smtpSend).mockRejectedValue(new Error("All recipients rejected"));
    const result = await client.callTool({ name: "send_message", arguments: {
      account: "work", to: ["a@example.com"], subject: "s", body: "b",
    } });
    expect(result.isError).toBe(true);
    expect(b.appendSent).not.toHaveBeenCalled();
  });
  it("send_message rejects header injection and bad addresses", async () => {
    const { client, b } = await connect(cfg({ SMTP_ENABLED: "true" }));
    const base = { account: "work", to: ["a@example.com"], subject: "s", body: "b" };
    for (const bad of [
      { subject: "hi\r\nBcc: evil@example.com" },
      { in_reply_to: "<x>\nBcc: evil@example.com" },
      { to: ["a@example.com\r\nBcc: evil@example.com"] },
      { to: ["not-an-address"] },
      { cc: ["evil@example.com\n"] },
    ]) {
      const r: any = await client.callTool({ name: "send_message", arguments: { ...base, ...bad } });
      expect(r.isError).toBe(true);
    }
    expect(b.smtpSend).not.toHaveBeenCalled();
  });
  it("send_message errors when account has no SMTP host", async () => {
    const { client, b } = await connect(cfg({ SMTP_ENABLED: "true" }));
    const r: any = await client.callTool({ name: "send_message", arguments: { account: "personal", to: ["a@example.com"], subject: "s", body: "b" } });
    expect(r.isError).toBe(true);
    expect(b.smtpSend).not.toHaveBeenCalled();
  });
  it("list_accounts never leaks hosts or passwords", async () => {
    const r = await ctx.client.callTool({ name: "list_accounts", arguments: {} });
    const text = (r as any).content[0].text;
    expect(parse(r)).toEqual([{ name: "work", address: "work@example.com" }, { name: "personal", address: "me@example.org" }]);
    expect(text).not.toMatch(/placeholder|imap\.example/);
  });
  it("list_accounts includes the from override when set", async () => {
    const { client } = await connect(cfg({ IMAP_WORK_FROM: "edmund@k0edl.com" }));
    const r = await client.callTool({ name: "list_accounts", arguments: {} });
    expect(parse(r)).toEqual([
      { name: "work", address: "work@example.com", from: "edmund@k0edl.com" },
      { name: "personal", address: "me@example.org" },
    ]);
    expect((r as any).content[0].text).not.toMatch(/placeholder|imap\.example/);
  });
  it("send_message uses the FROM override for the envelope sender and From header", async () => {
    const { client, b } = await connect(cfg({ SMTP_ENABLED: "true", IMAP_WORK_FROM: "edmund@k0edl.com" }));
    const r = parse(await client.callTool({ name: "send_message", arguments: {
      account: "work", to: ["a@example.com"], subject: "s", body: "b" } }));
    expect(r).toMatchObject({ status: "submitted", sent: true });
    const [, env, raw] = (b.smtpSend as any).mock.calls[0];
    expect(env).toEqual({ from: "edmund@k0edl.com", to: ["a@example.com"] });
    expect(raw.toString()).toMatch(/^From: edmund@k0edl.com$/m);
    expect(raw.toString()).not.toMatch(/^From: work@example.com$/m);
  });
  it("list_messages passes folder/limit/unread", async () => {
    await ctx.client.callTool({ name: "list_messages", arguments: { account: "work", limit: 5, unread_only: true } });
    expect(ctx.b.search).toHaveBeenCalledWith(expect.objectContaining({ name: "work" }), "INBOX", { unreadOnly: true }, 5);
  });
  it("search maps fields", async () => {
    await ctx.client.callTool({ name: "search", arguments: { account: "personal", from: "a@b.c", since: "2026-01-01", before: "2026-02-01", text: "invoice" } });
    expect(ctx.b.search).toHaveBeenCalledWith(expect.anything(), "INBOX",
      { from: "a@b.c", subject: undefined, text: "invoice", since: "2026-01-01", before: "2026-02-01" }, 50);
  });
  it.each(["since", "before"])("search rejects invalid %s dates before calling the backend", async (field) => {
    for (const value of ["2026-99-99junk", "2026-01-01junk", "2026-01-01\n", "2026-01-01T00:00:00Z",
      "2026-2-01", "2026-00-01", "2026-13-01", "2026-01-00", "2026-04-31", "2026-02-29", "1900-02-29", ""]) {
      const r = await ctx.client.callTool({ name: "search", arguments: {
        account: "work", from: "sender@example.com", [field]: value,
      } });
      expect(r.isError, value).toBe(true);
    }
    expect(ctx.b.search).not.toHaveBeenCalled();
  });
  it("search rejects inverted date ranges before calling the backend", async () => {
    const r = await ctx.client.callTool({ name: "search", arguments: {
      account: "work", since: "2026-03-01", before: "2026-02-28",
    } });
    expect(r.isError).toBe(true);
    expect(ctx.b.search).not.toHaveBeenCalled();
  });
  it.each([
    {}, { since: "2024-02-29" }, { before: "2000-02-29" },
    { since: "2024-02-29", before: "2024-03-01" },
    { since: "2026-01-01", before: "2026-01-01" },
  ])("search preserves valid date constraints %j", async (dates) => {
    const r = await ctx.client.callTool({ name: "search", arguments: { account: "work", ...dates } });
    expect(r.isError).not.toBe(true);
    expect(ctx.b.search).toHaveBeenCalledWith(expect.anything(), "INBOX", expect.objectContaining(dates), 50);
  });
  it("read_message caps body using MAX_BODY_CHARS", async () => {
    const m = parse(await ctx.client.callTool({ name: "read_message", arguments: { account: "work", uidValidity: "123", uid: 7 } }));
    expect(ctx.b.read).toHaveBeenCalledWith(expect.anything(), "INBOX", 7, "123", 50);
    expect(m.uidValidity).toBe("123");
    expect(m.body.length).toBe(50);
    expect(m.attachments[0].filename).toBe("a.pdf");
  });
  it("mark_read / mark_unread", async () => {
    await ctx.client.callTool({ name: "mark_read", arguments: { account: "work", uidValidity: "123", uids: [1, 2] } });
    await ctx.client.callTool({ name: "mark_unread", arguments: { account: "work", uidValidity: "123", uids: [3] } });
    expect(ctx.b.setSeen).toHaveBeenNthCalledWith(1, expect.anything(), "INBOX", [1, 2], "123", true);
    expect(ctx.b.setSeen).toHaveBeenNthCalledWith(2, expect.anything(), "INBOX", [3], "123", false);
  });
  it.each(["read_message", "mark_read", "mark_unread"])("%s requires valid UIDVALIDITY before invoking the backend", async (name) => {
    for (const value of [undefined, "", "0", "-1", "1.5", "0123", "4294967296", 123]) {
      const r = await ctx.client.callTool({ name, arguments: {
        account: "work", uid: 7, uids: [7], ...(value === undefined ? {} : { uidValidity: value }),
      } });
      expect(r.isError).toBe(true);
    }
    expect(ctx.b.read).not.toHaveBeenCalled();
    expect(ctx.b.setSeen).not.toHaveBeenCalled();
  });
  it.each(["read_message", "mark_read", "mark_unread"])("%s accepts UID 4294967295", async (name) => {
    const uid = 4294967295;
    const r = await ctx.client.callTool({ name, arguments: {
      account: "work", uidValidity: "123", ...(name === "read_message" ? { uid } : { uids: [1, uid] }),
    } });
    expect(r.isError).not.toBe(true);
    if (name === "read_message") {
      expect(ctx.b.read).toHaveBeenCalledWith(expect.anything(), "INBOX", uid, "123", 50);
    } else {
      expect(ctx.b.setSeen).toHaveBeenCalledWith(expect.anything(), "INBOX", [1, uid], "123", name === "mark_read");
    }
  });
  it.each(["read_message", "mark_read", "mark_unread"])("%s rejects UID 4294967296 and non-integer UIDs before invoking the backend", async (name) => {
    for (const uid of [4294967296, 1.5, "7", 0, -1]) {
      const r = await ctx.client.callTool({ name, arguments: {
        account: "work", uidValidity: "123", ...(name === "read_message" ? { uid } : { uids: [1, uid] }),
      } });
      expect(r.isError).toBe(true);
    }
    expect(ctx.b.read).not.toHaveBeenCalled();
    expect(ctx.b.setSeen).not.toHaveBeenCalled();
  });
  it.each(["list_messages", "search"])("%s exposes UIDVALIDITY in message references", async (name) => {
    const result = parse(await ctx.client.callTool({ name, arguments: { account: "work" } }));
    expect(result[0]).toMatchObject({ uid: 7, uidValidity: "123" });
  });
  it.each(["mark_read", "mark_unread"])("%s accepts the maximum 500 UIDs", async (name) => {
    const uids = Array.from({ length: 500 }, (_, i) => i + 1);
    const r = await ctx.client.callTool({ name, arguments: { account: "work", folder: "INBOX", uidValidity: "123", uids } });
    expect(r.isError).not.toBe(true);
    expect(ctx.b.setSeen).toHaveBeenCalledWith(expect.anything(), "INBOX", uids, "123", name === "mark_read");
  });
  it("enforces the input element budget including nested unknown fields", async () => {
    // Two top-level members, one nested member, and 1,021 array entries total 1,024.
    const argumentsAtLimit = { account: "work", extra: { values: Array(1021).fill(0) } };
    const accepted = await ctx.client.callTool({ name: "list_folders", arguments: argumentsAtLimit });
    expect(accepted.isError).not.toBe(true);
    expect(ctx.b.listFolders).toHaveBeenCalledTimes(1);
    vi.mocked(ctx.b.listFolders).mockClear();

    const rejected = await ctx.client.callTool({
      name: "list_folders",
      arguments: { account: "work", extra: { values: Array(1022).fill(0) } },
    });
    expect(rejected.isError).toBe(true);
    expect(rejected.content).toEqual([
      { type: "text", text: expect.stringContaining("arguments contain more than the maximum of 1024 elements") },
    ]);
    expect(ctx.b.listFolders).not.toHaveBeenCalled();
  });
  it("unknown account is an error", async () => {
    const r: any = await ctx.client.callTool({ name: "list_folders", arguments: { account: "nope" } });
    expect(r.isError).toBe(true);
  });
  it.each([
    ["search", "search", "IMAP search failed", { account: "work" }],
    ["list_messages", "search", "IMAP search failed", { account: "work" }],
    ["mark_read", "setSeen", "IMAP flag update failed", { account: "work", uids: [1], uidValidity: "123" }],
    ["mark_unread", "setSeen", "IMAP flag update failed", { account: "work", uids: [1], uidValidity: "123" }],
  ] as const)("%s preserves fixed refusals but redacts backend details", async (name, method, message, args) => {
    for (const [failure, expected] of [
      [new Error(message), `Error: ${message}`],
      [new Error(`${message}: synthetic private detail`), "backend_error"],
      [new Error("synthetic private detail"), "backend_error"],
      [message, "backend_error"],
      [null, "backend_error"],
    ] as const) {
      vi.mocked(ctx.b[method]).mockRejectedValueOnce(failure);
      expect(await ctx.client.callTool({ name, arguments: args })).toEqual({
        isError: true,
        content: [{ type: "text", text: expected }],
      });
    }
  });
});

it("shares send quotas across MCP servers and accounts before SMTP submission", async () => {
  const limits = new RequestLimits({ global: 8, perAccount: 2, queue: 16, requests: 120, sends: 1, windowMs: 60000, timeoutMs: 30000 });
  const first = await connect(cfg({ SMTP_ENABLED: "true" }), mock(), limits);
  const second = await connect(cfg({ SMTP_ENABLED: "true" }), mock(), limits);
  const params = { name: "send_message", arguments: { account: "work", to: ["a@example.com"], subject: "test", body: "test" } };
  try {
    expect((await first.client.callTool(params)).isError).not.toBe(true);
    const result = await second.client.callTool(params);
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([{ type: "text", text: "Error: Send quota exceeded" }]);
    expect(second.b.smtpSend).not.toHaveBeenCalled();
  } finally { await first.client.close(); await second.client.close(); }
});
