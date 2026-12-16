"use strict";

// Only forward parsed account lines. Never forward raw stdout or login prompts.
function logRow(event, targets, aliases) {
  const account = String(event.accountName || "").trim().toLowerCase();
  const email = String(event.email || "").trim().toLowerCase();
  if (event.kind === "account-start" && account && !account.includes("@")) {
    aliases.set(account, email);
  }
  const user = aliases.get(account) || account;
  const target = email.includes("@") ? email : user;
  if (!targets.has(target) || (user.includes("@") && user !== target)) return;
  const title = String(event.title || "");
  if (!/^[\w .:-]{1,60}$/.test(title)) return;
  const message = String(event.message || "");
  if (/login-number|password|passcode|api.?key|session.?id|mfa|2fa|pin\b|passwd|secret|token|bearer|cookie|auth|otp|verification|approval|select number|\bcode\b|proxy|https?:|\b\d{6,8}\b|[\w-]{32}/i.test([event.kind,title,message].join(" "))) return;
  return {
    time: Date.now(), email: target, level: event.level,
    message: (title + " · " + message.replace(/\S*@\S*/g, "").trim()).slice(0, 500),
  };
}

function createStream(command, send, credentials = () => null) {
  const targets = new Set(command.targetEmails.map(e => e.trim().toLowerCase()));
  const aliases = new Map();
  const secrets = [...targets].flatMap(email => Object.values(credentials({ email }) || {})).filter(Boolean);
  const queue = [];
  let started = false, closed = false, sending = false, lastSent = Date.now();
  const timer = setInterval(flush, 500);
  timer.unref();

  async function flush() {
    if (!started || sending || (!closed && !queue.length && Date.now() - lastSent < 30000)) return;
    sending = true;
    const rows = queue.splice(0, 80);
    const done = closed && !queue.length;
    if (done) clearInterval(timer);
    try {
      const response = await send({ rows, done });
      if (response.status === 404) {
        closed = true;
        clearInterval(timer);
      }
    } catch { /* Best effort. A disconnected collector must never block the bot. */ }
    lastSent = Date.now();
    sending = false;
  }
  return {
    entry(event) {
      if (closed) return;
      if (event.kind === "run-end") return this.finish();
      const row = logRow(event, targets, aliases);
      if (row && !secrets.some(secret => row.message.includes(secret))) queue.push(row);
      if (queue.length > 1000) queue.shift();
    },
    start() { started = true; void flush(); },
    cancel() { closed = true; clearInterval(timer); },
    finish() {
      if (closed) return;
      closed = true;
      void flush();
    },
  };
}
module.exports = { createStream, logRow };
