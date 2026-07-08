const fs = require("node:fs");
const path = require("node:path");

const { markDownloaded, readJson } = require("./dola_queue");

function arg(name, fallback) {
  const idx = process.argv.indexOf(`--${name}`);
  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback;
}

function hasFlag(name) {
  return process.argv.includes(`--${name}`);
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function readTask(taskDir) {
  if (!taskDir) throw new Error("taskDir is required");
  const taskPath = path.join(taskDir, "task.json");
  if (!fs.existsSync(taskPath)) throw new Error(`task.json missing: ${taskPath}`);
  return readJson(taskPath);
}

function readAccounts(accountsPath) {
  const source = readJson(accountsPath);
  return Array.isArray(source.accounts) ? source.accounts : [];
}

function accountForWorker(accounts, worker) {
  return accounts.find((account) => account.worker === worker) || null;
}

function isStableDownload(file, minBytes = 1024 * 512) {
  if (!fs.existsSync(file)) return false;
  if (/\.(crdownload|tmp|part)$/i.test(file)) return false;
  const stat = fs.statSync(file);
  return stat.isFile() && stat.size >= minBytes;
}

function scanDownloadCandidates(downloadDir, { sinceMs = 0, minBytes = 1024 * 512 } = {}) {
  if (!downloadDir || !fs.existsSync(downloadDir)) return [];
  return fs.readdirSync(downloadDir)
    .filter((entry) => /\.mp4$/i.test(entry))
    .map((entry) => path.join(downloadDir, entry))
    .filter((file) => isStableDownload(file, minBytes))
    .map((file) => {
      const stat = fs.statSync(file);
      return { file, size: stat.size, mtimeMs: stat.mtimeMs };
    })
    .filter((item) => !sinceMs || item.mtimeMs >= sinceMs)
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
}

function selectDownload({ explicitFile, downloadDir, sinceMs, minBytes }) {
  if (explicitFile) {
    if (!isStableDownload(explicitFile, minBytes)) throw new Error(`download file is missing or too small: ${explicitFile}`);
    const stat = fs.statSync(explicitFile);
    return { file: explicitFile, size: stat.size, mtimeMs: stat.mtimeMs, explicit: true };
  }
  const candidates = scanDownloadCandidates(downloadDir, { sinceMs, minBytes });
  if (candidates.length === 0) throw new Error(`no stable mp4 download found in ${downloadDir}`);
  if (candidates.length > 1) {
    throw new Error(`ambiguous mp4 downloads in ${downloadDir}: ${candidates.map((item) => path.basename(item.file)).join(", ")}`);
  }
  return { ...candidates[0], explicit: false };
}

function ensureDifferentPath(source, target) {
  return path.resolve(source).toLowerCase() !== path.resolve(target).toLowerCase();
}

function archiveDownload({ taskDir, downloadFile, accountsPath, queuePath, copy = true, minBytes = 1024 * 512, sinceMs = 0 }) {
  const task = readTask(taskDir);
  const accounts = readAccounts(accountsPath);
  const account = accountForWorker(accounts, task.worker);
  if (!account) throw new Error(`account not found for worker: ${task.worker}`);
  const selected = selectDownload({
    explicitFile: downloadFile,
    downloadDir: account.downloadDir,
    sinceMs,
    minBytes,
  });

  const output = task.output;
  if (!output) throw new Error("task output is missing");
  fs.mkdirSync(path.dirname(output), { recursive: true });
  if (ensureDifferentPath(selected.file, output)) {
    if (copy) fs.copyFileSync(selected.file, output);
    else fs.renameSync(selected.file, output);
  }
  const item = markDownloaded({
    queuePath,
    clipId: task.clipId,
    output,
    doneDir: path.dirname(output),
  });
  const receipt = {
    archivedAt: new Date().toISOString(),
    worker: task.worker,
    provider: account.provider || null,
    clipId: task.clipId,
    source: selected.file,
    output,
    copy,
    sourceSize: selected.size,
    queueStatus: item.status,
  };
  writeJson(path.join(path.dirname(output), `${path.parse(output).name}.download-receipt.json`), receipt);
  return { task, account, selected, output, item, receipt };
}

function formatResult(result) {
  return [
    `Archived clip ${result.task.clipId}`,
    `Worker: ${result.task.worker}`,
    `Source: ${result.selected.file}`,
    `Output: ${result.output}`,
    `Queue status: ${result.item.status}`,
    "",
  ].join("\n");
}

function main() {
  const root = arg("root", "/home/ubuntu/dola-server");
  const result = archiveDownload({
    taskDir: arg("taskDir"),
    downloadFile: arg("file"),
    accountsPath: arg("accounts", path.join(root, "10_浏览器生成_DOLA", "accounts.json")),
    queuePath: arg("queue", path.join(root, "10_浏览器生成_DOLA", "queue", "凡人修蛊传_EP001_full_001_026.queue.json")),
    copy: !hasFlag("move"),
    minBytes: Number(arg("minBytes", String(1024 * 512))),
    sinceMs: Number(arg("sinceMs", "0")),
  });
  process.stdout.write(hasFlag("json") ? `${JSON.stringify(result, null, 2)}\n` : formatResult(result));
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  }
}

module.exports = {
  archiveDownload,
  scanDownloadCandidates,
  selectDownload,
};
