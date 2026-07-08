const http = require("node:http");
const path = require("node:path");

const { prepareWorkerPackage, summarizeQueue, markDownloaded, markRetryPending, markSubmitted } = require("./dola_queue");
const { summarizeAccounts } = require("./dola_account_pool");

function arg(name, fallback) {
  const idx = process.argv.indexOf(`--${name}`);
  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback;
}

function defaultConfig(root = "/home/ubuntu/dola-server") {
  return {
    root,
    workRoot: path.join(root, "10_浏览器生成_DOLA"),
    queuePath: path.join(root, "10_浏览器生成_DOLA", "queue", "凡人修蛊传_EP001_full_001_026.queue.json"),
    accountsPath: path.join(root, "10_浏览器生成_DOLA", "accounts.json"),
  };
}

function jsonResponse(status, body) {
  return { status, body };
}

function routeRequest({ method, url, body = {}, config = defaultConfig() }) {
  const pathname = new URL(url, "http://localhost").pathname;

  if (method === "GET" && pathname === "/health") {
    return jsonResponse(200, { ok: true });
  }

  if (method === "GET" && pathname === "/queue/status") {
    return jsonResponse(200, summarizeQueue({ queuePath: config.queuePath }));
  }

  if (method === "GET" && pathname === "/accounts/status") {
    return jsonResponse(200, summarizeAccounts({ accountsPath: config.accountsPath, queuePaths: [config.queuePath] }));
  }

  if (method === "POST" && pathname === "/tasks/prepare") {
    const worker = body.worker;
    if (!worker) return jsonResponse(400, { error: "worker is required" });
    const task = prepareWorkerPackage({
      queuePath: config.queuePath,
      worker,
      workRoot: config.workRoot || path.join(config.root, "10_浏览器生成_DOLA"),
    });
    return jsonResponse(200, task);
  }

  if (method === "POST" && pathname === "/tasks/downloaded") {
    const { clipId, output, doneDir } = body;
    if (!clipId) return jsonResponse(400, { error: "clipId is required" });
    if (!output) return jsonResponse(400, { error: "output is required" });
    if (!doneDir) return jsonResponse(400, { error: "doneDir is required" });
    return jsonResponse(200, markDownloaded({ queuePath: config.queuePath, clipId, output, doneDir }));
  }

  if (method === "POST" && pathname === "/tasks/submitted") {
    const { clipId, providerJobId, note } = body;
    if (!clipId) return jsonResponse(400, { error: "clipId is required" });
    return jsonResponse(200, markSubmitted({ queuePath: config.queuePath, clipId, providerJobId, note }));
  }

  if (method === "POST" && pathname === "/tasks/retry") {
    const { clipId, error } = body;
    if (!clipId) return jsonResponse(400, { error: "clipId is required" });
    return jsonResponse(200, markRetryPending({ queuePath: config.queuePath, clipId, error }));
  }

  return jsonResponse(404, { error: "not found" });
}

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (error) {
        reject(error);
      }
    });
    req.on("error", reject);
  });
}

function startServer({ port = 18761, config = defaultConfig() } = {}) {
  const server = http.createServer(async (req, res) => {
    try {
      const body = await readRequestBody(req);
      const response = routeRequest({ method: req.method, url: req.url, body, config });
      res.writeHead(response.status, { "content-type": "application/json; charset=utf-8" });
      res.end(`${JSON.stringify(response.body, null, 2)}\n`);
    } catch (error) {
      res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
      res.end(`${JSON.stringify({ error: error.message }, null, 2)}\n`);
    }
  });
  server.listen(port, "127.0.0.1");
  return server;
}

function main() {
  const command = process.argv[2];
  if (command !== "serve") throw new Error("usage: node dola_worker_api.js serve [--port 18761]");
  const port = Number(arg("port", "18761"));
  const root = arg("root", "/home/ubuntu/dola-server");
  const server = startServer({ port, config: defaultConfig(root) });
  process.stdout.write(`DOLA worker API listening on http://127.0.0.1:${port}\n`);
  process.on("SIGINT", () => server.close(() => process.exit(0)));
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  }
}

module.exports = { defaultConfig, routeRequest, startServer };
