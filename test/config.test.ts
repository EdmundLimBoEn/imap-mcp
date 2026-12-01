import { describe, it, expect } from "vitest";
import { loadConfig } from "../src/config.js";
import { baseEnv, cfg, TOKEN } from "./helpers.js";

describe("loadConfig", () => {
  const numericSettings = ["PORT", "IMAP_WORK_PORT", "IMAP_WORK_SMTP_PORT", "MAX_BODY_CHARS"];
  it.each(numericSettings)("rejects invalid numeric values for %s without echoing them", (name) => {
    const max = name === "MAX_BODY_CHARS" ? 1_048_576 : 65535;
    for (const value of ["", " ", "0", "-1", "1.5", "NaN", "Infinity", "-Infinity", "1e309",
      "0x10", "1e3", "123junk", "sensitive-test-value", String(max + 1), "9007199254740993"]) {
      expect(() => cfg({ [name]: value })).toThrow(
        new Error(`Invalid numeric setting: ${name} (expected an integer from 1 to ${max})`),
      );
    }
  });
  it.each([1, 65535])("accepts port boundary %s for all transports", (port) => {
    const c = cfg({ PORT: String(port), IMAP_WORK_PORT: String(port), IMAP_WORK_SMTP_PORT: String(port) });
    expect(c.port).toBe(port);
    expect(c.accounts.get("work")!.port).toBe(port);
    expect(c.accounts.get("work")!.smtp!.port).toBe(port);
  });
  it.each([1, 1_048_576])("accepts body limit boundary %s", (limit) => {
    expect(cfg({ MAX_BODY_CHARS: String(limit) }).maxBodyChars).toBe(limit);
  });
  it("preserves numeric defaults when settings are absent", () => {
    const c = loadConfig({ ...baseEnv, IMAP_PERSONAL_PORT: undefined });
    expect(c.port).toBe(8787);
    expect(c.maxBodyChars).toBe(20000);
    expect(c.accounts.get("work")!.port).toBe(993);
    expect(c.accounts.get("personal")!.port).toBe(143);
    expect(c.accounts.get("work")!.smtp!.port).toBe(465);
  });
  it.each(["IMAP_WORK_TLS", "IMAP_WORK_SMTP_TLS", "SMTP_ENABLED", "IMAP_READ_ONLY", "IMAP_TLS_INSECURE"])(
    "rejects unknown boolean values for %s without echoing the value",
    (name) => {
      for (const value of ["tru", "flase", "2", " true "]) {
        expect(() => cfg({ [name]: value })).toThrow(`Invalid boolean setting: ${name}`);
      }
    },
  );
  it.each([
    ["true", true], ["1", true], ["YES", true], ["On", true],
    ["false", false], ["0", false], ["NO", false], ["Off", false],
  ])("parses boolean spelling %s", (value, expected) => {
    const c = cfg({ IMAP_WORK_TLS: String(value), IMAP_WORK_SMTP_TLS: String(value), SMTP_ENABLED: String(value), IMAP_READ_ONLY: String(value) });
    expect(c.accounts.get("work")!.tls).toBe(expected);
    expect(c.accounts.get("work")!.smtp!.tls).toBe(expected);
    expect(c.smtpEnabled).toBe(expected);
    expect(c.readOnly).toBe(expected);
  });
  it("uses defaults for empty boolean values", () => {
    const c = cfg({ IMAP_WORK_TLS: "", IMAP_WORK_SMTP_TLS: "", SMTP_ENABLED: "", IMAP_READ_ONLY: "" });
    expect(c.accounts.get("work")!.tls).toBe(true);
    expect(c.accounts.get("work")!.smtp!.tls).toBe(true);
    expect(c.smtpEnabled).toBe(false);
    expect(c.readOnly).toBe(false);
  });
  it("refuses to start without a bearer token", () => {
    expect(() => loadConfig({ ...baseEnv, MCP_BEARER_TOKEN: "" })).toThrow(/MCP_BEARER_TOKEN/);
    expect(() => loadConfig({ ...baseEnv, MCP_BEARER_TOKEN: "short" })).toThrow(/MCP_BEARER_TOKEN/);
  });
  it("accepts a valid bearer token at startup", () => {
    expect(cfg({ MCP_BEARER_TOKEN: TOKEN }).bearerToken).toBe(TOKEN);
  });
  it("rejects the shipped bearer placeholder at startup without echoing it", () => {
    expect(() => cfg({ MCP_BEARER_TOKEN: "change-me-generate-with-openssl-rand-hex-32" })).toThrow(
      new Error("MCP_BEARER_TOKEN must be set (at least 16 characters); refusing to start"),
    );
  });
  it("rejects whitespace-padded bearer tokens at startup without echoing them", () => {
    for (const value of [` ${TOKEN}`, `${TOKEN} `, `\t${TOKEN}\n`, " ".repeat(16)]) {
      expect(() => cfg({ MCP_BEARER_TOKEN: value })).toThrow(
        new Error("MCP_BEARER_TOKEN must be set (at least 16 characters); refusing to start"),
      );
    }
  });
  it("parses multiple accounts with defaults", () => {
    const c = cfg();
    expect([...c.accounts.keys()]).toEqual(["work", "personal"]);
    expect(c.accounts.get("work")).toMatchObject({ port: 993, tls: true });
    expect(c.accounts.get("personal")).toMatchObject({ port: 143, tls: false });
  });
  it("SMTP is gated off by default and parsed per account", () => {
    const c = cfg();
    expect(c.smtpEnabled).toBe(false);
    expect(c.readOnly).toBe(false);
    expect(c.accounts.get("work")!.smtp).toEqual({ host: "smtp.example.com", port: 465, tls: true });
    expect(c.accounts.get("personal")!.smtp).toBeUndefined();
    expect(cfg({ SMTP_ENABLED: "true", IMAP_WORK_SENT: "Sent Items" }).accounts.get("work")!.sentFolder).toBe("Sent Items");
  });
  it("requires per-account vars", () => {
    const env: Record<string, string> = { ...baseEnv };
    delete env.IMAP_WORK_PASS;
    expect(() => loadConfig(env)).toThrow(/IMAP_WORK_PASS/);
  });

  it("parses an optional IMAP_<ACCT>_FROM override and treats empty as unset", () => {
    expect(cfg().accounts.get("work")!.from).toBeUndefined();
    expect(cfg({ IMAP_WORK_FROM: "" }).accounts.get("work")!.from).toBeUndefined();
    expect(cfg({ IMAP_WORK_FROM: "edmund@k0edl.com" }).accounts.get("work")).toMatchObject({
      user: "work@example.com",
      from: "edmund@k0edl.com",
    });
  });
  it("rejects invalid IMAP_<ACCT>_FROM values without echoing them", () => {
    for (const value of ["not-an-address", "no-at-or-dot", "edmund@", "@k0edl.com", "edmund@k0edl",
      "edmund@k0edl.com\n", "edmund@k0edl.com\r\nBcc: evil@example.com", " edmund@k0edl.com",
      "edmund@k0edl.com ", "edmund k0edl@example.com"]) {
      expect(() => cfg({ IMAP_WORK_FROM: value })).toThrow(new Error("Invalid email setting: IMAP_WORK_FROM"));
    }
  });
});
