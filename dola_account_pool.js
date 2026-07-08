const fs = require("node:fs");
const path = require("node:path");

function arg(name, fallback) {
  const idx = process.argv.indexOf(`--${name}`);
  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function localDate() {
  return new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Shanghai" });
}

function isToday(value, today) {
  return typeof value === "string" && value.startsWith(today);
}

function capacityForProvider(provider) {
  if (provider === "dola") return 3;
  if (provider === "doubao") return 3;
  return 0;
}

function unitCostForProvider(provider) {
  if (provider === "dola") return 2;
  return 1;
}

function accountNumber(worker) {
  const match = String(worker || "").match(/(\d+)$/);
  return match ? Number(match[1]) : null;
}

function nextCdpPort(worker, accounts) {
  const used = new Set(accounts.map((account) => Number(account.cdpPort || 0)).filter(Boolean));
  const numeric = accountNumber(worker);
  const preferred = numeric ? 9222 + numeric : 0;
  if (preferred && !used.has(preferred)) return preferred;
  let port = Math.max(9222, ...used) + 1;
  while (used.has(port)) port += 1;
  return port;
}

function todayManualUsage(account, today) {
  const dated = account.manualUsage && account.manualUsage[today];
  const remainingUnits = Number(dated && dated.remainingUnits);
  return {
    clips: Number(dated && dated.clips ? dated.clips : 0),
    units: Number(dated && dated.units ? dated.units : 0),
    remainingUnits: Number.isFinite(remainingUnits) ? remainingUnits : null,
    quotaBlocked: Boolean(dated && dated.quotaBlocked),
  };
}

function buildAccountRecord({ existing = {}, accounts = [], worker, provider = "dola", label, email, phone, status, dailyCapacity, dailyUnits, usedToday, remainingUnits, quotaBlocked, today = localDate(), dolaRoot = "/home/ubuntu/dola-server" }) {
  if (!worker) throw new Error("worker is required");
  const next = {
    ...existing,
    worker,
    provider,
    label: label || existing.label || worker,
    email: email || existing.email || null,
    phone: phone || existing.phone || null,
    status: status || existing.status || "needs_login",
    dailyCapacity: Number(dailyCapacity || existing.dailyCapacity || capacityForProvider(provider)),
    dailyUnits: Number(dailyUnits || existing.dailyUnits || (provider === "dola" ? 6 : capacityForProvider(provider))),
    cdpPort: Number(existing.cdpPort || nextCdpPort(worker, accounts)),
  };
  if (usedToday !== undefined && usedToday !== null || remainingUnits !== undefined && remainingUnits !== null || quotaBlocked !== undefined && quotaBlocked !== null) {
    next.manualUsage = { ...(existing.manualUsage || {}) };
    next.manualUsage[today] = {
      ...(next.manualUsage[today] || {}),
      note: "manual DOLA page evidence",
    };
    if (usedToday !== undefined && usedToday !== null) next.manualUsage[today].clips = Number(usedToday);
    if (remainingUnits !== undefined && remainingUnits !== null) next.manualUsage[today].remainingUnits = Number(remainingUnits);
    if (quotaBlocked !== undefined && quotaBlocked !== null) next.manualUsage[today].quotaBlocked = String(quotaBlocked) !== "false";
  }
  next.browserProfile = existing.browserProfile || path.join(dolaRoot, "profiles", worker);
  next.downloadDir = existing.downloadDir || path.join(dolaRoot, "downloads", worker);
  next.logDir = existing.logDir || path.join(dolaRoot, "logs", worker);
  return next;
}

function upsertAccount({ accountsPath, worker, provider = "dola", label, email, phone, status, dailyCapacity, dailyUnits, usedToday, remainingUnits, quotaBlocked, today = localDate(), dolaRoot = "/home/ubuntu/dola-server" }) {
  const source = fs.existsSync(accountsPath) ? readJson(accountsPath) : { schemaVersion: 1, accounts: [] };
  const accounts = Array.isArray(source.accounts) ? source.accounts : [];
  const idx = accounts.findIndex((account) => account.worker === worker);
  const existing = idx >= 0 ? accounts[idx] : {};
  if (email) {
    const duplicate = accounts.find((account) => account.email === email && account.worker !== worker);
    if (duplicate) throw new Error(`email already belongs to ${duplicate.worker}: ${email}`);
  }
  if (phone) {
    const duplicate = accounts.find((account) => account.phone === phone && account.worker !== worker);
    if (duplicate) throw new Error(`phone already belongs to ${duplicate.worker}: ${phone}`);
  }
  const record = buildAccountRecord({ existing, accounts, worker, provider, label, email, phone, status, dailyCapacity, dailyUnits, usedToday, remainingUnits, quotaBlocked, today, dolaRoot });
  if (idx >= 0) accounts[idx] = record;
  else accounts.push(record);
  source.schemaVersion = source.schemaVersion || 1;
  source.accounts = accounts;
  writeJson(accountsPath, source);
  fs.mkdirSync(record.browserProfile, { recursive: true });
  fs.mkdirSync(record.downloadDir, { recursive: true });
  fs.mkdirSync(record.logDir, { recursive: true });
  return record;
}

function setAccountStatus({ accountsPath, worker, loginId, status, allNeedsLogin = false }) {
  if (!status) throw new Error("status is required");
  const source = readJson(accountsPath);
  const accounts = Array.isArray(source.accounts) ? source.accounts : [];
  const now = new Date().toISOString();
  const matches = allNeedsLogin
    ? accounts.filter((account) => account.status === "needs_login")
    : accounts.filter((account) => (
      (worker && account.worker === worker) ||
      (loginId && (account.email === loginId || account.phone === loginId || account.label === loginId))
    ));
  if (matches.length === 0) throw new Error("no matching account found");
  for (const account of matches) {
    account.status = status;
    account.statusUpdatedAt = now;
  }
  writeJson(accountsPath, source);
  return {
    updatedAt: now,
    count: matches.length,
    accounts: matches.map((account) => ({
      worker: account.worker,
      provider: account.provider,
      email: account.email || null,
      phone: account.phone || null,
      status: account.status,
    })),
  };
}

function summarizeAccounts({ accountsPath, queuePaths, today = localDate() }) {
  const source = readJson(accountsPath);
  const accounts = Array.isArray(source.accounts) ? source.accounts : [];
  const counters = new Map();

  for (const account of accounts) {
    const manual = todayManualUsage(account, today);
    counters.set(account.worker, {
      downloadedToday: manual.clips,
      claimedActive: 0,
      manualClipsToday: manual.clips,
      manualUnitsToday: manual.units,
      manualRemainingUnits: manual.remainingUnits,
      manualQuotaBlocked: manual.quotaBlocked,
    });
  }

  for (const queuePath of queuePaths) {
    const queue = readJson(queuePath);
    for (const item of queue.items || []) {
      if (!item.worker || !counters.has(item.worker)) continue;
      const counter = counters.get(item.worker);
      if (item.status === "downloaded" && isToday(item.downloadedAt, today)) counter.downloadedToday += 1;
      if (item.status === "claimed" || item.status === "submitted") counter.claimedActive += 1;
    }
  }

  return {
    today,
    accounts: accounts.map((account) => {
      const counter = counters.get(account.worker) || { downloadedToday: 0, claimedActive: 0, manualClipsToday: 0, manualUnitsToday: 0, manualRemainingUnits: null, manualQuotaBlocked: false };
      const provider = account.provider || "unknown";
      const dailyCapacity = Number(account.dailyCapacity || capacityForProvider(provider));
      const dailyUnits = Number(account.dailyUnits || (provider === "dola" ? 6 : dailyCapacity));
      const unitCost = unitCostForProvider(provider);
      const estimatedUsedUnits = counter.manualUnitsToday + counter.downloadedToday * unitCost;
      const remainingUnits = Number.isFinite(counter.manualRemainingUnits)
        ? counter.manualRemainingUnits
        : Math.max(0, dailyUnits - estimatedUsedUnits);
      const clipRemaining = Math.max(0, dailyCapacity - counter.downloadedToday);
      const unitRemaining = Math.floor(remainingUnits / unitCost);
      const status = account.status || "unknown";
      const canUseAccount = status === "logged_in";
      const quotaBlocked = counter.manualQuotaBlocked || remainingUnits < unitCost;
      const remainingToday = Math.min(clipRemaining, unitRemaining);
      const availableToClaim = canUseAccount && !quotaBlocked
        ? Math.max(0, Math.min(clipRemaining - counter.claimedActive, unitRemaining - counter.claimedActive))
        : 0;
      return {
        worker: account.worker,
        provider,
        label: account.label || account.worker,
        email: account.email || null,
        phone: account.phone || null,
        status,
        dailyCapacity,
        dailyUnits,
        unitCost,
        cdpPort: account.cdpPort || null,
        browserProfile: account.browserProfile || null,
        downloadDir: account.downloadDir || null,
        logDir: account.logDir || null,
        downloadedToday: counter.downloadedToday,
        manualClipsToday: counter.manualClipsToday || 0,
        manualUnitsToday: counter.manualUnitsToday || 0,
        remainingUnits,
        quotaBlocked,
        claimedActive: counter.claimedActive,
        remainingToday,
        availableToClaim,
      };
    }),
  };
}

function main() {
  const command = process.argv[2];
  const root = arg("root", "/home/ubuntu/dola-server");
  const dolaRoot = arg("dolaRoot", "/home/ubuntu/dola-server");
  const accountsPath = arg("accounts", path.join(root, "10_浏览器生成_DOLA", "accounts.json"));
  const queue = arg("queue", path.join(root, "10_浏览器生成_DOLA", "queue", "凡人修蛊传_EP001_full_001_026.queue.json"));

  if (command === "status" || command === "list") {
    process.stdout.write(`${JSON.stringify(summarizeAccounts({ accountsPath, queuePaths: [queue] }), null, 2)}\n`);
    return;
  }

  if (command === "add") {
    process.stdout.write(`${JSON.stringify(upsertAccount({
      accountsPath,
      worker: arg("worker"),
      provider: arg("provider", "dola"),
      label: arg("label"),
      email: arg("email"),
      phone: arg("phone"),
      status: arg("status"),
      dailyCapacity: arg("dailyCapacity"),
      dailyUnits: arg("dailyUnits"),
      usedToday: arg("usedToday"),
      remainingUnits: arg("remainingUnits"),
      quotaBlocked: arg("quotaBlocked"),
      dolaRoot,
    }), null, 2)}\n`);
    return;
  }

  if (command === "set-status") {
    process.stdout.write(`${JSON.stringify(setAccountStatus({
      accountsPath,
      worker: arg("worker"),
      loginId: arg("loginId"),
      status: arg("status"),
      allNeedsLogin: process.argv.includes("--allNeedsLogin"),
    }), null, 2)}\n`);
    return;
  }

  throw new Error("usage: node dola_account_pool.js <status|list|add|set-status> [--accounts FILE] [--queue FILE] [--worker NAME] [--email EMAIL] [--phone PHONE] [--status logged_in]");
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  }
}

module.exports = { buildAccountRecord, capacityForProvider, nextCdpPort, setAccountStatus, summarizeAccounts, unitCostForProvider, upsertAccount };
