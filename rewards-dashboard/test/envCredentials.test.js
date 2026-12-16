"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  parseEnvContent,
  extractAccountCredentials,
  decodeBase32,
  generateTotp,
  EnvCredentialsStore,
} = require("../lib/envCredentials");

describe("parseEnvContent", () => {
  it("parses standard, quoted, export, and hash-containing passwords", () => {
    const raw = [
      "# comment",
      "ACCOUNT_1_EMAIL=alice@example.com",
      "ACCOUNT_1_PASSWORD=pass#with#hashes!",
      'ACCOUNT_1_TOTP_SECRET="JBSW Y3DP EHPK 3PXP"',
      "export ACCOUNT_2_EMAIL='bob@example.com'",
      "ACCOUNT_2_PASSWORD='quoted \"pass\" #1'",
      "",
    ].join("\n");

    const parsed = parseEnvContent(raw);
    assert.equal(parsed.ACCOUNT_1_EMAIL, "alice@example.com");
    assert.equal(parsed.ACCOUNT_1_PASSWORD, "pass#with#hashes!");
    assert.equal(parsed.ACCOUNT_1_TOTP_SECRET, "JBSW Y3DP EHPK 3PXP");
    assert.equal(parsed.ACCOUNT_2_EMAIL, "bob@example.com");
    assert.equal(parsed.ACCOUNT_2_PASSWORD, 'quoted "pass" #1');
  });
});

describe("generateTotp (RFC 6238 SHA1 vectors)", () => {
  // RFC 6238 test secret ASCII "12345678901234567890" -> Base32: GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ
  const rfcSecret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

  it("matches RFC 6238 8-digit SHA1 test vectors", () => {
    assert.equal(generateTotp(rfcSecret, 59 * 1000, { digits: 8 }).code, "94287082");
    assert.equal(generateTotp(rfcSecret, 1111111109 * 1000, { digits: 8 }).code, "07081804");
    assert.equal(generateTotp(rfcSecret, 1234567890 * 1000, { digits: 8 }).code, "89005924");
  });

  it("handles spaces, lowercase, dashes, and otpauth URIs", () => {
    const a = generateTotp(rfcSecret, 1234567890 * 1000);
    const b = generateTotp("gezd-gnbv gy3t qojq gezd gnbv gy3t qojq====", 1234567890 * 1000);
    const c = generateTotp(
      `otpauth://totp/Microsoft:user@example.com?secret=${rfcSecret}&issuer=Microsoft`,
      1234567890 * 1000,
    );
    assert.equal(a.code, "005924");
    assert.equal(b.code, a.code);
    assert.equal(c.code, a.code);
    assert.equal(a.remainingSec, 30);
    assert.equal(a.period, 30);
  });

  it("returns null for invalid Base32 secrets", () => {
    assert.equal(decodeBase32(""), null);
    assert.equal(decodeBase32("INVALID!@#0189"), null);
    assert.equal(generateTotp("INVALID!@#"), null);
  });
});

describe("EnvCredentialsStore", () => {
  it("loads accounts, computes TOTP, returns passwords, and reloads on change", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rewards-env-test-"));
    const envFile = path.join(dir, ".env");
    try {
      fs.writeFileSync(
        envFile,
        [
          "ACCOUNT_1_EMAIL=User@Example.com",
          "ACCOUNT_1_PASSWORD=secret-pass-1",
          "ACCOUNT_1_TOTP_SECRET=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ",
          "ACCOUNT_2_EMAIL=nopass@example.com",
        ].join("\n"),
      );

      const store = new EnvCredentialsStore(envFile);
      assert.equal(store.isAvailable(), true);
      assert.equal(store.hasTotp({ email: "user@example.com" }), true);
      assert.equal(store.hasPassword({ email: "user@example.com" }), true);
      assert.equal(store.hasPassword({ email: "nopass@example.com" }), false);

      const pw = store.getPassword({ email: "user@example.com" });
      assert.equal(pw.password, "secret-pass-1");
      assert.equal(pw.index, 1);

      const totps = store.allTotpCodes(1234567890 * 1000);
      assert.equal(totps.available, true);
      assert.equal(totps.accounts["user@example.com"].code, "005924");
      assert.equal(totps.accounts["user@example.com"].secret, "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
      assert.equal(totps.byIndex[1].code, "005924");

      const snapCreds = store.getSnapshotCredentials({ email: "user@example.com" });
      assert.equal(snapCreds.password, "secret-pass-1");
      assert.equal(snapCreds.totpSecret, "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");

      // Modify file and ensure reload
      fs.writeFileSync(
        envFile,
        [
          "ACCOUNT_1_EMAIL=User@Example.com",
          "ACCOUNT_1_PASSWORD=updated-pass-2",
          "ACCOUNT_1_TOTP_SECRET=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ",
        ].join("\n"),
      );
      const pw2 = store.getPassword({ index: 1 });
      assert.equal(pw2.password, "updated-pass-2");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
