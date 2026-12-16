"use strict";
const fs = require("node:fs");
const crypto = require("node:crypto");
const { parseEnvContent, EnvCredentialsStore, decodeBase32 } = require("./envCredentials");

const fields = [
  "EMAIL",
  "PASSWORD",
  "TOTP_SECRET",
  "RECOVERY_EMAIL",
  "GEO_LOCALE",
  "LANG_CODE",
  "PROXY_HTTP",
  "PROXY_URL",
  "PROXY_PORT",
  "PROXY_USERNAME",
  "PROXY_PASSWORD",
  "SAVE_FINGERPRINT_MOBILE",
  "SAVE_FINGERPRINT_DESKTOP",
];
const hidden = new Set(["PASSWORD", "TOTP_SECRET", "PROXY_PASSWORD"]);
function check(condition, message, statusCode = 400) {
  if (!condition) throw Object.assign(new Error(message), { statusCode });
}
function normalize(input, prior = {}) {
  const row = { ...prior };
  for (const key of fields) {
    if (!Object.hasOwn(input, key)) continue;
    const value = String(input[key]);
    check(value.length <= 2048 && !/[\r\n\0]/.test(value), "Invalid field: " + key);
    row[key] = hidden.has(key) ? value : value.trim();
  }
  check(/^[^\s@/\\]+@[^\s@/\\]+$/.test(row.EMAIL || ""), "Invalid email");
  check(!row.TOTP_SECRET || decodeBase32(row.TOTP_SECRET), "Invalid TOTP secret");
  check(
    !row.PROXY_PORT || (/^\d+$/.test(row.PROXY_PORT) && Number(row.PROXY_PORT) <= 65535),
    "Invalid port",
  );
  check(!row.PROXY_URL?.includes("@"), "Use separate proxy credentials");
  check(
    !row.GEO_LOCALE || /^(auto|[a-z]{2})$/i.test(row.GEO_LOCALE),
    "Use auto or a two-letter country code",
  );
  if (row.LANG_CODE) {
    try {
      Intl.getCanonicalLocales(row.LANG_CODE);
    } catch {
      check(false, "Invalid language tag");
    }
  }
  if (row.PROXY_URL) {
    let url;
    try {
      url = new URL(row.PROXY_URL.includes("://") ? row.PROXY_URL : "http://" + row.PROXY_URL);
    } catch {
      check(false, "Invalid proxy URL");
    }
    check(
      ["http:", "https:", "socks4:", "socks5:"].includes(url.protocol) && url.hostname,
      "Unsupported proxy",
    );
    check(Number(row.PROXY_PORT) > 0, "Proxy port required");
    check(!!row.PROXY_USERNAME === !!row.PROXY_PASSWORD, "Provide both proxy username and password");
    check(!url.protocol.startsWith("socks") || !row.PROXY_USERNAME, "SOCKS authentication unsupported");
  } else {
    check(
      !Number(row.PROXY_PORT) && !row.PROXY_USERNAME && !row.PROXY_PASSWORD && row.PROXY_HTTP !== "true",
      "Proxy URL required",
    );
  }
  return row;
}

class AccountVault extends EnvCredentialsStore {
  constructor(db, key, envFile, configFile) {
    super(envFile);
    check(/^[a-f\d]{64}$/i.test(key || ""), "Set POOL_KEY to 32 random bytes in hex");
    this.key = Buffer.from(key, "hex");
    this.db = db;
    this._available = true;
    db.exec(
      `CREATE TABLE IF NOT EXISTS pool_vault (id INTEGER PRIMARY KEY AUTOINCREMENT, data BLOB NOT NULL)`,
    );
    // Record zero holds the settings. A missing/incorrect key must never reset the roster.
    if (!db.prepare("SELECT 1 FROM pool_vault WHERE id=0").get()) {
      const config = JSON.parse(fs.readFileSync(configFile, "utf8"));
      db.prepare("INSERT INTO pool_vault VALUES(0,?)").run(this.seal(config));
    }
    this.read(0);
  }
  seal(obj) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", this.key, iv);
    const data = Buffer.concat([cipher.update(JSON.stringify(obj)), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), data]);
  }
  open(data) {
    const cipher = crypto.createDecipheriv("aes-256-gcm", this.key, data.slice(0, 12));
    cipher.setAuthTag(data.slice(12, 28));
    return JSON.parse(Buffer.concat([cipher.update(data.slice(28)), cipher.final()]).toString());
  }
  read(id) {
    const record = this.db.prepare("SELECT data FROM pool_vault WHERE id=?").get(id);
    check(record, "Account not found", 404);
    return this.open(record.data);
  }
  update(id, value) {
    this.db.prepare("UPDATE pool_vault SET data=? WHERE id=?").run(this.seal(value), id);
  }
  list() {
    return this.db
      .prepare("SELECT * FROM pool_vault WHERE id>0 ORDER BY id")
      .all()
      .map(({ id, data }) => ({
        index: id,
        ...this.open(data),
      }));
  }
  publicList() {
    return this.list().map((row) => ({
      index: row.index,
      email: row.EMAIL,
      geoLocale: row.GEO_LOCALE || "auto",
      langCode: row.LANG_CODE || "en",
      hasTotp: !!row.TOTP_SECRET,
      hasRecoveryEmail: !!row.RECOVERY_EMAIL,
      fields: Object.fromEntries(Object.entries(row).filter(([k]) => fields.includes(k) && !hidden.has(k))),
    }));
  }
  _load() {
    const byIndex = new Map(),
      byEmail = new Map();
    for (const a of this.list()) {
      const value = { index: a.index, email: a.EMAIL, password: a.PASSWORD, totpSecret: a.TOTP_SECRET };
      byIndex.set(a.index, value);
      byEmail.set(a.EMAIL.toLowerCase(), value);
    }
    return { byIndex, byEmail };
  }
  isAvailable() {
    return true;
  }
  mutate({ action, index, values }, locked) {
    const prior = this.list();
    const known = new Set(prior.map((a) => a.EMAIL.toLowerCase()));
    const insert = this.db.prepare("INSERT INTO pool_vault(data) VALUES(?)");
    if (action === "backup")
      return { backup: this.seal({ version: 1, accounts: prior }).toString("base64") };
    if (action === "import" || action === "restore") {
      const records = [];
      if (action === "restore") {
        try {
          const backup = this.open(Buffer.from(values, "base64"));
          if (backup.version !== 1 || !Array.isArray(backup.accounts)) throw Error();
          records.push(...backup.accounts);
        } catch {
          check(false, "Invalid backup or encryption key");
        }
      } else {
        check(this.filePath && fs.existsSync(this.filePath), "BOT_ENV_FILE is unavailable");
        const vars = parseEnvContent(fs.readFileSync(this.filePath, "utf8"));
        for (const key of Object.keys(vars)) {
          const prefix = key.match(/^(ACCOUNT_[1-9]\d*_)EMAIL$/)?.[1];
          if (!prefix || !vars[key].trim()) continue;
          records.push(
            Object.fromEntries(fields.filter((k) => prefix + k in vars).map((k) => [k, vars[prefix + k]])),
          );
        }
      }
      const additions = [];
      for (const record of records) {
        const row = normalize(record);
        if (known.has(row.EMAIL.toLowerCase())) continue;
        known.add(row.EMAIL.toLowerCase());
        additions.push(row);
      }
      this.db.exec("BEGIN IMMEDIATE");
      try {
        for (const row of additions) insert.run(this.seal(row));
        this.db.exec("COMMIT");
      } catch (e) {
        this.db.exec("ROLLBACK");
        throw e;
      }
      return { imported: additions.length };
    }
    if (action === "add") {
      const row = normalize(values);
      check(!known.has(row.EMAIL.toLowerCase()), "Account already exists", 409);
      insert.run(this.seal(row));
    } else {
      const row = prior.find((a) => a.index === index);
      check(row, "Account not found", 404);
      check(!locked(row.EMAIL), "Account queued or running", 409);
      if (action === "delete") this.db.prepare("DELETE FROM pool_vault WHERE id=?").run(index);
      else {
        check(action === "edit" && (!values.EMAIL || values.EMAIL === row.EMAIL), "Email is immutable");
        this.update(index, normalize(values, this.read(index)));
      }
    }
    return { ok: true };
  }
}
module.exports = { AccountVault, fields, check, normalize };
