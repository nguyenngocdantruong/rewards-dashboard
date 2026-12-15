"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const {
  generateTotp,
  isValidTotpSecret,
  sanitizePayloadForClient,
} = require("../lib/totp");

describe("central lib/totp", () => {
  const rfcSecret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

  it("generates RFC 6238 TOTP codes", () => {
    const res = generateTotp(rfcSecret, 1234567890 * 1000);
    assert.equal(res.code, "005924");
    assert.equal(res.remainingSec, 30);
    assert.equal(isValidTotpSecret(rfcSecret), true);
    assert.equal(isValidTotpSecret("!!!"), false);
  });

  it("strips raw secrets while keeping legacy cluster payloads intact", () => {
    const payload = {
      schemaVersion: 1,
      clusterName: "mixed",
      accounts: [
        {
          email: "new@example.com",
          lastPoints: 5000,
          password: "my-secret-password",
          totpSecret: rfcSecret,
        },
        {
          email: "legacy@example.com",
          lastPoints: 3000,
          status: "success",
        },
      ],
    };

    const clean = sanitizePayloadForClient(payload);
    assert.equal(clean.accounts.length, 2);

    assert.equal(clean.accounts[0].password, undefined);
    assert.equal(clean.accounts[0].totpSecret, undefined);
    assert.equal(clean.accounts[0].hasPassword, true);
    assert.equal(clean.accounts[0].hasTotpSecret, true);
    assert.equal(clean.accounts[0].lastPoints, 5000);

    assert.equal(clean.accounts[1].password, undefined);
    assert.equal(clean.accounts[1].totpSecret, undefined);
    assert.equal(clean.accounts[1].hasPassword, false);
    assert.equal(clean.accounts[1].hasTotpSecret, false);
    assert.equal(clean.accounts[1].status, "success");
  });
});
