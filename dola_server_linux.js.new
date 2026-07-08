/**
 * DOLA CDP API Server (Linux) — 日本服务器上运行
 * 通过 spawn 调用 dola_cdp_worker.js CLI 命令，包装为 REST API
 *
 * 接口:
 *   GET  /health                    → 健康检查
 *   GET  /accounts/status           → 账号池状态
 *   GET  /queue/status              → 队列状态
 *   POST /video/generate            → 提交视频生成任务
 *        body: { prompt, imageBase64List?, duration?, worker? }
 *   GET  /video/status/:taskId      → 查询任务状态
 *   GET  /video/result/:taskId      → 获取视频结果元数据
 *   GET  /video/file/:taskId        → 下载视频文件
 *   GET  /screenshot                → 截图调试
 *   GET  /page/text                 → 页面文本调试
 *
 * 启动:
 *   DISPLAY=:99 node dola_server_linux.js --port 18762 --cdp-port 9223
 */

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { spawn, execSync } = require("node:child_process");

// ── 参数 ──────────────────────────────────────────────────────
function arg(name, fallback) {
  const idx = process.argv.indexOf(`--${name}`);
  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback;
}

const PORT = Number(arg("port", "18762"));
const CDP_PORT = Number(arg("cdp-port", "9223"));
const DATA_DIR = arg("data-dir", "/home/ubuntu/dola-server");
const WORKER_SCRIPT = path.join(DATA_DIR, "dola_cdp_worker.js");
const QUEUE_SCRIPT = path.join(DATA_DIR, "dola_queue.js");
const ACCOUNT_POOL_SCRIPT = path.join(DATA_DIR, "dola_account_pool.js");
const ACCOUNTS_PATH = path.join(DATA_DIR, "accounts.json");
const DOWNLOADS_DIR = path.join(DATA_DIR, "downloads");
const INBOX_DIR = path.join(DATA_DIR, "inbox");

fs.mkdirSync(DOWNLOADS_DIR, { recursive: true });
fs.mkdirSync(INBOX_DIR, { recursive: true });

// ── 任务存储 ──────────────────────────────────────────────────
const tasks = new Map();
let nextTaskId = 1;

// ── 工具函数 ──────────────────────────────────────────────────
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function getJson(port, pathname) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: "127.0.0.1", port, path: pathname, timeout: 5000 }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", c => body += c);
      res.on("end", () => { try { resolve(JSON.parse(body)); } catch (e) { reject(e); } });
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
  });
}

function runWorker(args, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    const proc = spawn("node", [WORKER_SCRIPT, ...args], {
      cwd: DATA_DIR,
      env: { ...process.env },
      timeout: timeoutMs,
    });
    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", d => stdout += d);
    proc.stderr.on("data", d => stderr += d);
    proc.on("close", (code) => {
      if (code === 0) {
        try { resolve(JSON.parse(stdout)); }
        catch { resolve({ ok: true, raw: stdout.slice(0, 2000) }); }
      } else {
        reject(new Error(`Worker exit ${code}: ${(stderr || stdout).slice(0, 500)}`));
      }
    });
    proc.on("error", reject);
  });
}

function runScript(scriptPath, args, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const proc = spawn("node", [scriptPath, ...args], {
      cwd: DATA_DIR, timeout: timeoutMs,
    });
    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", d => stdout += d);
    proc.stderr.on("data", d => stderr += d);
    proc.on("close", (code) => {
      if (code === 0) {
        try { resolve(JSON.parse(stdout)); }
        catch { resolve({ ok: true, raw: stdout.slice(0, 2000) }); }
      } else {
        reject(new Error(`Script exit ${code}: ${(stderr || stdout).slice(0, 500)}`));
      }
    });
    proc.on("error", reject);
  });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", c => raw += c);
    req.on("end", () => { try { resolve(raw ? JSON.parse(raw) : {}); } catch (e) { reject(e); } });
    req.on("error", reject);
  });
}

function sendJson(res, status, body) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body, null, 2));
}

function getSafeVideoFile(task) {
  if (!task || !task.videoPath) return null;
  const file = path.resolve(task.videoPath);
  const root = path.resolve(DOWNLOADS_DIR);
  if (!file.startsWith(root + path.sep) && file !== root) return null;
  if (!fs.existsSync(file)) return null;
  const stat = fs.statSync(file);
  if (!stat.isFile() || stat.size < 12) return null;
  return { file, stat };
}

// ── 账号池 ────────────────────────────────────────────────────
function readAccounts() {
  try {
    return JSON.parse(fs.readFileSync(ACCOUNTS_PATH, "utf8").replace(/^\uFEFF/, ""));
  } catch { return { accounts: [] }; }
}

function findAvailableWorker(preferredWorker) {
  const data = readAccounts();
  const today = new Date().toISOString().slice(0, 10);
  const check = (w) => {
    if (!w || w.status !== "logged_in") return false;
    const u = w.manualUsage?.[today];
    if (u?.quotaBlocked) return false;
    if (u?.remainingUnits !== undefined && u.remainingUnits <= 0) return false;
    return true;
  };
  if (preferredWorker) {
    const w = data.accounts.find(a => a.worker === preferredWorker);
    if (check(w)) return w;
  }
  return data.accounts.find(a => a.provider === "dola" && check(a))
      || data.accounts.find(a => a.provider === "doubao" && check(a))
      || null;
}

// ── 任务包创建 ────────────────────────────────────────────────
function createTaskPackage(taskId, worker, prompt, imageBase64List, duration) {
  const taskDir = path.join(INBOX_DIR, worker.worker, `task_${taskId}`);
  const refsDir = path.join(taskDir, "refs");
  fs.mkdirSync(refsDir, { recursive: true });
  fs.writeFileSync(path.join(taskDir, "prompt.txt"), prompt, "utf8");

  const imagePaths = [];
  if (imageBase64List?.length > 0) {
    imageBase64List.forEach((b64, i) => {
      const clean = b64.replace(/^data:image\/[^;]+;base64,/, "");
      const p = path.join(refsDir, `ref_${String(i + 1).padStart(3, "0")}.jpg`);
      fs.writeFileSync(p, Buffer.from(clean, "base64"));
      imagePaths.push(p);
    });
  }

  const taskJson = {
    clipId: `task_${taskId}`,
    novel: "toonflow",
    episode: "toonflow",
    worker: worker.worker,
    provider: worker.provider,
    prompt, duration,
    safeRefs: imagePaths.map(p => path.basename(p)),
    imagePaths,
    createdAt: new Date().toISOString(),
  };
  fs.writeFileSync(path.join(taskDir, "task.json"), JSON.stringify(taskJson, null, 2), "utf8");
  return taskDir;
}

// ── 视频生成主流程 ────────────────────────────────────────────

/**
 * 生成内联提交脚本 — 在同一个 CDP 会话中完成 stage + submit
 * 避免 stage 和 submit 分开执行导致页面状态丢失
 */
function createInlineSubmitScript(taskDir, cdpPort, duration, prompt) {
  return `// Auto-generated inline submit script
const http = require("http");
const fs = require("fs");
const path = require("path");
const WebSocket = require("ws");

const PORT = ${cdpPort};
const TASK_DIR = ${JSON.stringify(taskDir)};
const DURATION = ${duration};
const PROMPT = ${JSON.stringify(prompt)};

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function getJson(port, pathname) {
  return new Promise((resolve, reject) => {
    http.get({ host: "127.0.0.1", port, path: pathname, timeout: 5000 }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", c => body += c);
      res.on("end", () => { try { resolve(JSON.parse(body)); } catch (e) { reject(e); } });
    }).on("error", reject);
  });
}

// Read task.json
const taskJson = JSON.parse(fs.readFileSync(path.join(TASK_DIR, "task.json"), "utf8"));

async function main() {
  console.log("[inline] Connecting to CDP port " + PORT);
  const version = await getJson(PORT, "/json/version");
  let tabs = await getJson(PORT, "/json/list");
  
  // Find DOLA tab
  let tab = tabs.find(t => t.type === "page" && t.url && t.url.includes("dola.com"));
  if (!tab) {
    // Create new tab
    const ws = new WebSocket(version.webSocketDebuggerUrl);
    await new Promise((r, e) => { ws.on("open", r); ws.on("error", e); });
    const result = await new Promise(r => {
      const id = 1;
      ws.send(JSON.stringify({ id, method: "Target.createTarget", params: { url: "https://www.dola.com/chat/" } }));
      ws.on("message", (data) => { const msg = JSON.parse(data); if (msg.id === id) r(msg.result); });
    });
    ws.close();
    await sleep(3000);
    tabs = await getJson(PORT, "/json/list");
    tab = tabs.find(t => t.id === result.targetId) || tabs.find(t => t.type === "page" && t.url?.includes("dola.com"));
  }
  if (!tab) throw new Error("No DOLA tab found");
  console.log("[inline] Tab: " + tab.url);

  // Connect via browser WS
  const ws = new WebSocket(version.webSocketDebuggerUrl);
  await new Promise((r, e) => { ws.on("open", r); ws.on("error", e); });
  
  let nextId = 1;
  const pending = new Map();
  const events = [];
  ws.on("message", (data) => {
    const msg = JSON.parse(data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message));
      else resolve(msg.result);
    } else if (msg.method) {
      events.push(msg);
    }
  });

  function send(method, params = {}, sid) {
    const id = nextId++;
    const payload = { id, method, params };
    if (sid) payload.sessionId = sid;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify(payload));
    });
  }

  function evaluate(expr, sid) {
    return send("Runtime.evaluate", { expression: expr, returnByValue: true }, sid);
  }

  // Attach to tab
  const attached = await send("Target.attachToTarget", { targetId: tab.id, flatten: true });
  const sid = attached.sessionId;
  await send("Runtime.enable", {}, sid);
  await send("Page.enable", {}, sid);
  await send("Network.enable", {}, sid);
  console.log("[inline] Attached to tab, session=" + sid);
  
  // Navigate to new chat page for fresh start
  await send("Page.navigate", { url: "https://www.dola.com/chat/" }, sid);
  await sleep(3000);
  console.log("[inline] Navigated to new chat page");

  // Step 1: Click "Create Video" button
  console.log("[inline] Step 1: Click Create Video...");
  let r = await evaluate(\`(() => {
    const btns = [...document.querySelectorAll("button,[role=button],div,span")];
    const targets = btns.filter(el => {
      const label = (el.innerText || el.textContent || "").trim();
      return (label === "Create Video" || label === "视频生成") && el.offsetWidth > 0;
    });
    if (targets.length === 0) return { clicked: false, reason: "not found" };
    const target = targets[targets.length - 1];
    target.click();
    return { clicked: true, text: target.innerText.trim() };
  })()\`, sid);
  console.log("[inline] Create Video click: " + JSON.stringify(r.result.value));
  await sleep(2000);

  // Step 1b: Select "Seedance 2.0" from the dropdown
  console.log("[inline] Step 1b: Select Seedance 2.0...");
  r = await evaluate(\`(() => {
    const btns = [...document.querySelectorAll("button,[role=button],div,span,li")];
    const targets = btns.filter(el => {
      const label = (el.innerText || el.textContent || "").trim();
      return (label === "Seedance 2.0" || label === "Seedance" || (label.includes("Seedance") && label.length < 30)) && el.offsetWidth > 0 && el.offsetWidth < 300 && el.offsetHeight < 100;
    });
    if (targets.length === 0) return { clicked: false, reason: "Seedance option not found" };
    targets[0].click();
    return { clicked: true, text: targets[0].innerText.trim() };
  })()\`, sid);
  console.log("[inline] Seedance select: " + JSON.stringify(r.result.value));
  await sleep(2000);

  // Step 2: Upload reference images if any
  const imagePaths = taskJson.imagePaths || [];
  if (imagePaths.length > 0) {
    console.log("[inline] Step 2: Upload " + imagePaths.length + " images...");
    // Set files via DOM
    r = await evaluate(\`(() => {
      const inputs = [...document.querySelectorAll('input[type="file"]')];
      return { count: inputs.length, accept: inputs[0]?.accept || "" };
    })()\`, sid);
    console.log("[inline] File inputs: " + JSON.stringify(r.result.value));
    
    // Use CDP to set files
    for (let i = 0; i < imagePaths.length; i++) {
      try {
        const fileContent = fs.readFileSync(imagePaths[i]);
        const base64 = fileContent.toString("base64");
        // Find file input and set files
        const doc = await send("DOM.getDocument", {}, sid);
        const inputs = await send("DOM.querySelectorAll", { nodeId: doc.root.nodeId, selector: 'input[type="file"]' }, sid);
        if (inputs.nodeIds && inputs.nodeIds.length > 0) {
          await send("DOM.setFileInputFiles", { nodeId: inputs.nodeIds[0], files: [imagePaths[i]] }, sid);
          console.log("[inline] Uploaded image " + (i + 1));
          await sleep(1500);
        }
      } catch (e) {
        console.log("[inline] Upload error: " + e.message);
      }
    }
    await sleep(2000);
  } else {
    console.log("[inline] Step 2: No reference images to upload");
  }

  // Step 3: Fill prompt
  console.log("[inline] Step 3: Fill prompt...");
  r = await evaluate(\`(() => {
    const tas = [...document.querySelectorAll("textarea")];
    const target = tas.find(t => t.offsetWidth > 0 && (t.placeholder || "").includes("Describe")) || tas.find(t => t.offsetWidth > 0);
    if (!target) {
      const editable = document.querySelector("div[contenteditable=true]");
      if (editable && editable.offsetWidth > 0) {
        editable.innerText = ${JSON.stringify(prompt)};
        editable.dispatchEvent(new Event("input", { bubbles: true }));
        return { filled: true, method: "contenteditable", length: editable.innerText.length };
      }
    }
    if (!target) return { filled: false, reason: "textarea not found", count: tas.length };
    const nativeInputValueSetter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value").set;
    nativeInputValueSetter.call(target, ${JSON.stringify(prompt)});
    target.dispatchEvent(new Event("input", { bubbles: true }));
    target.dispatchEvent(new Event("change", { bubbles: true }));
    return { filled: true, length: target.value.length, preview: target.value.slice(0, 50) };
  })()\`, sid);
  console.log("[inline] Prompt fill: " + JSON.stringify(r.result.value));
  await sleep(1000);

  // Step 4: Click send button
  console.log("[inline] Step 4: Click send...");
  r = await evaluate(\`(() => {
    const btns = [...document.querySelectorAll("button,[role=button]")];
    const sendBtns = btns.filter(b => {
      const rect = b.getBoundingClientRect();
      const cls = (b.className || "").toLowerCase();
      const aria = (b.getAttribute("aria-label") || "").toLowerCase();
      return rect.y > window.innerHeight - 150 && rect.x > window.innerWidth / 2 && !b.disabled && (cls.includes("send") || aria.includes("send") || cls.includes("submit") || b.type === "submit" || (b.offsetWidth < 50 && b.offsetHeight < 50));
    });
    if (sendBtns.length === 0) {
      // Try any clickable button in bottom right
      const bottomBtns = btns.filter(b => {
        const rect = b.getBoundingClientRect();
        return rect.y > window.innerHeight - 150 && rect.x > window.innerWidth - 200 && !b.disabled && b.offsetWidth > 0;
      });
      if (bottomBtns.length === 0) return { clicked: false, reason: "send button not found" };
      bottomBtns[bottomBtns.length - 1].click();
      return { clicked: true, via: "fallback-bottom" };
    }
    sendBtns[sendBtns.length - 1].click();
    return { clicked: true, via: "send-class" };
  })()\`, sid);
  console.log("[inline] Send click: " + JSON.stringify(r.result.value));

  if (!r.result.value.clicked) {
    // Output failure result
    console.log(JSON.stringify({ ok: false, verified: false, error: "Send button not clicked: " + (r.result.value.reason || "") }));
    ws.close();
    return;
  }

  // Step 5: Wait and check if generation started
  console.log("[inline] Step 5: Wait for generation to start...");
  await sleep(10000);
  
  r = await evaluate(\`(() => {
    const text = document.body.innerText || "";
    return {
      title: document.title,
      hasGenerating: text.includes("生成中") || text.includes("Generating") || text.includes("请耐心等候"),
      hasReady: text.includes("你的视频生成好啦") || text.includes("video is ready"),
      hasQuotaBlock: text.includes("今日剩余 0") || text.includes("额度不足") || text.includes("生成次数已经达到上限"),
      hasContentReject: text.includes("我暂时无法生成你要求的内容") || text.includes("无法使用当前内容生成"),
      hasPortraitBlock: text.includes("肖像保护") || text.includes("真实人物照片"),
      bodyPreview: text.slice(0, 300),
    };
  })()\`, sid);
  console.log("[inline] Page state: " + JSON.stringify(r.result.value));
  
  const state = r.result.value;
  if (state.hasQuotaBlock) {
    console.log(JSON.stringify({ ok: false, verified: false, error: "Quota exhausted" }));
    ws.close();
    return;
  }
  if (state.hasContentReject) {
    console.log(JSON.stringify({ ok: false, verified: false, error: "Content rejected" }));
    ws.close();
    return;
  }
  if (state.hasPortraitBlock) {
    console.log(JSON.stringify({ ok: false, verified: false, error: "Portrait protection triggered" }));
    ws.close();
    return;
  }

  // Submit succeeded
  console.log(JSON.stringify({ ok: true, verified: true, state }));
  ws.close();
}

main().catch(e => {
  console.log(JSON.stringify({ ok: false, verified: false, error: e.message }));
  console.error(e);
  process.exit(1);
});
`;
}

async function generateVideo(taskId) {
  const task = tasks.get(taskId);
  if (!task) return;

  try {
    // 1. 找可用账号
    task.status = "finding_worker";
    const worker = findAvailableWorker(task._preferredWorker);
    if (!worker) throw new Error("No available DOLA/Doubao account (all quota exhausted)");
    task.worker = worker.worker;
    task.cdpPort = CDP_PORT; // 服务器上只有一个 Chrome 实例，统一用 CDP_PORT
    console.log(`[Task ${taskId}] Worker: ${worker.worker} port=${task.cdpPort}`);

    // 2. 创建任务包
    task.status = "staging";
    const taskDir = createTaskPackage(taskId, worker, task.prompt, task._imageBase64List, task.duration);
    task.taskDir = taskDir;
    console.log(`[Task ${taskId}] TaskDir: ${taskDir}`);

    // 3. 在一个 CDP 会话中完成 stage + drysubmit + submit
    task.stage = "all_in_one";
    task.status = "submitting";
    console.log(`[Task ${taskId}] Running all-in-one submit...`);
    
    // 写一个临时脚本在服务器上执行，在同一个 CDP 会话中完成全部步骤
    const inlineScript = createInlineSubmitScript(taskDir, task.cdpPort, task.duration, task.prompt);
    const inlinePath = path.join(DATA_DIR, `inline_submit_${taskId}.js`);
    fs.writeFileSync(inlinePath, inlineScript, "utf8");
    
    const subResult = await new Promise((resolve, reject) => {
      const proc = spawn("node", [inlinePath], { cwd: DATA_DIR, timeout: 120000 });
      let stdout = "";
      let stderr = "";
      proc.stdout.on("data", d => { stdout += d; console.log(`[Task ${taskId} inline] ${d.toString().trim()}`); });
      proc.stderr.on("data", d => { stderr += d; });
      proc.on("close", (code) => {
        // 提取 stdout 中最后一行 JSON
        const lines = stdout.trim().split("\n");
        const lastJsonLine = lines.reverse().find(l => {
          try { JSON.parse(l.trim()); return true; } catch { return false; }
        });
        if (lastJsonLine) {
          try { resolve(JSON.parse(lastJsonLine.trim())); return; }
          catch {}
        }
        resolve({ ok: code === 0, raw: stdout.slice(0, 500), stderr: stderr.slice(0, 500) });
      });
      proc.on("error", reject);
    });
    
    console.log(`[Task ${taskId}] Submit result: ok=${subResult.ok}, verified=${subResult.verified}`);
    if (!subResult.ok) {
      throw new Error(`Submit failed: ${subResult.error || JSON.stringify(subResult).slice(0, 300)}`);
    }

    // 8. 轮询等待视频生成
    task.status = "generating";
    task.stage = "generating";
    const maxWaitMs = 20 * 60 * 1000;
    const startTime = Date.now();
    let videoUrl = "";

    while (Date.now() - startTime < maxWaitMs) {
      await sleep(10000);
      const elapsed = Math.floor((Date.now() - startTime) / 1000);
      console.log(`[Task ${taskId}] Polling... ${elapsed}s`);

      try {
        const media = await runWorker(["media", "--port", task.cdpPort], 15000);
        const text = JSON.stringify(media);
        if (/今日剩余 0|额度不足|生成次数已经达到上限/.test(text)) throw new Error("Quota exhausted");
        if (/我暂时无法生成你要求的内容|无法使用当前内容生成/.test(text)) throw new Error("Content rejected");
        if (/肖像保护|真实人物照片/.test(text)) throw new Error("Portrait protection triggered");

        const urls = [].concat(
          (media.mediaNodes || []).flatMap(n => [n.src, n.href, n.poster].filter(Boolean)),
          media.resources || []
        );
        videoUrl = urls.find(u => /mime_type=video_mp4|video_mp4|\.mp4|download=true/i.test(u)) || "";

        if (/你的视频生成好啦|Your video is ready|video is ready/i.test(text) || videoUrl) {
          console.log(`[Task ${taskId}] Video ready! URL: ${videoUrl.slice(0, 80)}...`);
          break;
        }
      } catch (e) {
        console.log(`[Task ${taskId}] Poll error: ${e.message}`);
      }
    }

    if (!videoUrl) throw new Error("Video generation timed out (20 min)");

    // 9. Harvest (下载视频) — 找到视频所在的标签页
    task.status = "downloading";
    task.stage = "harvest";
    
    // 找到包含视频的标签页（不是主页）
    const allTabs = await getJson(CDP_PORT, "/json/list");
    const videoTab = allTabs.find(t => t.type === "page" && t.url?.includes("dola.com/chat/") && !t.url.endsWith("/chat/"));
    const harvestArgs = ["harvest", "--taskDir", taskDir, "--port", task.cdpPort, "--noArchive"];
    if (videoTab) {
      harvestArgs.push("--tabId", videoTab.id);
      console.log(`[Task ${taskId}] Harvest from tab: ${videoTab.id} (${videoTab.title})`);
    }
    const harvestResult = await runWorker(harvestArgs, 60000);
    console.log(`[Task ${taskId}] Harvest: ${JSON.stringify(harvestResult).slice(0, 200)}`);

    // 找到下载的视频文件
    const downloadsRoot = DOWNLOADS_DIR;
    const files = fs.existsSync(downloadsRoot)
      ? fs.readdirSync(downloadsRoot).filter(f => /\.mp4$/i.test(f)).map(f => ({
          file: path.join(downloadsRoot, f),
          ...fs.statSync(path.join(downloadsRoot, f)),
        })).sort((a, b) => b.mtimeMs - a.mtimeMs)
      : [];

    if (files.length > 0) {
      task.videoPath = files[0].file;
      task.videoBase64 = fs.readFileSync(files[0].file).toString("base64");
      console.log(`[Task ${taskId}] Video file: ${files[0].file} (${files[0].size} bytes)`);
    } else {
      // 直接用 URL 下载
      console.log(`[Task ${taskId}] Downloading from URL directly...`);
      const resp = await fetch(videoUrl);
      if (!resp.ok) throw new Error(`Download failed: HTTP ${resp.status}`);
      const buf = Buffer.from(await resp.arrayBuffer());
      const vp = path.join(DOWNLOADS_DIR, `${taskId}.mp4`);
      fs.writeFileSync(vp, buf);
      task.videoPath = vp;
      task.videoBase64 = buf.toString("base64");
    }

    task.status = "completed";
    task.completedAt = new Date().toISOString();
    console.log(`[Task ${taskId}] COMPLETED`);

  } catch (e) {
    task.status = "failed";
    task.error = e.message;
    task.completedAt = new Date().toISOString();
    console.error(`[Task ${taskId}] FAILED: ${e.message}`);
  }
}

// ── HTTP 服务器 ───────────────────────────────────────────────
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const pathname = url.pathname;

  try {
    // GET /health
    if (req.method === "GET" && pathname === "/health") {
      let cdpOk = false;
      try { const v = await getJson(CDP_PORT, "/json/version"); cdpOk = !!v.Browser; } catch {}
      return sendJson(res, 200, { ok: true, port: PORT, cdpPort: CDP_PORT, cdpOk, tasks: tasks.size });
    }

    // GET /accounts/status
    if (req.method === "GET" && pathname === "/accounts/status") {
      try {
        const r = await runScript(ACCOUNT_POOL_SCRIPT, ["status", "--accounts", ACCOUNTS_PATH]);
        return sendJson(res, 200, r);
      } catch (e) { return sendJson(res, 200, readAccounts()); }
    }

    // GET /queue/status
    if (req.method === "GET" && pathname === "/queue/status") {
      const q = path.join(DATA_DIR, "queue");
      const files = fs.existsSync(q) ? fs.readdirSync(q).filter(f => f.endsWith(".json")) : [];
      return sendJson(res, 200, { queues: files });
    }

    // POST /video/generate
    if (req.method === "POST" && pathname === "/video/generate") {
      const body = await readBody(req);
      if (!body.prompt) return sendJson(res, 400, { error: "prompt is required" });

      const taskId = String(nextTaskId++);
      tasks.set(taskId, {
        taskId, status: "queued", stage: "init",
        prompt: body.prompt,
        duration: body.duration || 10,
        worker: body.worker || "",
        _preferredWorker: body.worker || "",
        _imageBase64List: body.imageBase64List || [],
        videoPath: "", videoBase64: "", error: "",
        createdAt: new Date().toISOString(), completedAt: null,
      });

      // 异步启动生成
      generateVideo(taskId).catch(e => console.error(`[Task ${taskId}] Uncaught: ${e.message}`));

      return sendJson(res, 200, { taskId, status: "queued" });
    }

    // GET /video/status/:taskId
    const statusMatch = pathname.match(/^\/video\/status\/(.+)$/);
    if (req.method === "GET" && statusMatch) {
      const task = tasks.get(statusMatch[1]);
      if (!task) return sendJson(res, 404, { error: "task not found" });
      return sendJson(res, 200, {
        taskId: task.taskId, status: task.status, stage: task.stage,
        error: task.error, worker: task.worker,
        createdAt: task.createdAt, completedAt: task.completedAt,
      });
    }

    // GET /video/result/:taskId
    const resultMatch = pathname.match(/^\/video\/result\/(.+)$/);
    if (req.method === "GET" && resultMatch) {
      const task = tasks.get(resultMatch[1]);
      if (!task) return sendJson(res, 404, { error: "task not found" });
      const video = getSafeVideoFile(task);
      return sendJson(res, 200, {
        taskId: task.taskId, status: task.status,
        videoReady: !!video,
        videoPath: task.videoPath,
        videoSize: video ? video.stat.size : 0,
        fileUrl: video ? `/video/file/${encodeURIComponent(task.taskId)}` : "",
        error: task.error,
      });
    }

    // GET /video/file/:taskId
    const fileMatch = pathname.match(/^\/video\/file\/(.+)$/);
    if (req.method === "GET" && fileMatch) {
      const task = tasks.get(decodeURIComponent(fileMatch[1]));
      if (!task) return sendJson(res, 404, { error: "task not found" });
      if (task.status !== "completed") return sendJson(res, 409, { error: "task not completed", status: task.status });
      const video = getSafeVideoFile(task);
      if (!video) return sendJson(res, 404, { error: "video file not found", videoPath: task.videoPath || "" });
      res.writeHead(200, {
        "content-type": "video/mp4",
        "content-length": String(video.stat.size),
        "content-disposition": `attachment; filename="${path.basename(video.file).replace(/"/g, "")}"`,
      });
      fs.createReadStream(video.file).pipe(res);
      return;
    }

    // GET /screenshot
    if (req.method === "GET" && pathname === "/screenshot") {
      try {
        const tabs = await getJson(CDP_PORT, "/json/list");
        const tab = tabs.find(t => t.type === "page" && t.url?.includes("dola.com"));
        if (!tab) return sendJson(res, 404, { error: "no DOLA tab" });
        // Use CDP to capture screenshot
        const WebSocket = require("ws");
        const ws = new WebSocket((await getJson(CDP_PORT, "/json/version")).webSocketDebuggerUrl);
        await new Promise((r, e) => { ws.on("open", r); ws.on("error", e); });
        let id = 1;
        const pending = new Map();
        ws.on("message", (data) => {
          const msg = JSON.parse(data);
          if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
        });
        function send(method, params = {}) { return new Promise(r => { const mid = id++; pending.set(mid, r); ws.send(JSON.stringify({ id: mid, method, params })); }); }
        const attached = await send("Target.attachToTarget", { targetId: tab.id, flatten: true });
        const sid = attached.sessionId;
        await send("Page.enable", {}, sid);
        const shot = await send("Page.captureScreenshot", { format: "jpeg", quality: 80 }, sid);
        ws.close();
        const buf = Buffer.from(shot.result.data, "base64");
        res.writeHead(200, { "content-type": "image/jpeg" });
        res.end(buf);
      } catch (e) { return sendJson(res, 500, { error: e.message }); }
    }

    // GET /page/text
    if (req.method === "GET" && pathname === "/page/text") {
      try {
        const tabs = await getJson(CDP_PORT, "/json/list");
        const tab = tabs.find(t => t.type === "page" && t.url?.includes("dola.com"));
        if (!tab) return sendJson(res, 404, { error: "no DOLA tab" });
        const WebSocket = require("ws");
        const ws = new WebSocket((await getJson(CDP_PORT, "/json/version")).webSocketDebuggerUrl);
        await new Promise((r, e) => { ws.on("open", r); ws.on("error", e); });
        let id = 1;
        const pending = new Map();
        ws.on("message", (data) => { const msg = JSON.parse(data); if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); } });
        function send(method, params = {}) { return new Promise(r => { const mid = id++; pending.set(mid, r); ws.send(JSON.stringify({ id: mid, method, params })); }); }
        const attached = await send("Target.attachToTarget", { targetId: tab.id, flatten: true });
        const sid = attached.sessionId;
        await send("Runtime.enable", {}, sid);
        const r = await send("Runtime.evaluate", {
          expression: `(() => ({ url: location.href, title: document.title, bodyText: (document.body.innerText||"").slice(0,1000), buttons: [...document.querySelectorAll("button")].map(b=>({text:b.textContent.trim().slice(0,50),disabled:b.disabled})) }))()`,
          returnByValue: true,
        }, sid);
        ws.close();
        return sendJson(res, 200, r.result.value);
      } catch (e) { return sendJson(res, 500, { error: e.message }); }
    }

    return sendJson(res, 404, { error: "not found", path: pathname });
  } catch (e) {
    return sendJson(res, 500, { error: e.message });
  }
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`[DOLA CDP API] Listening on http://0.0.0.0:${PORT}`);
  console.log(`[DOLA CDP API] Chrome CDP on port ${CDP_PORT}`);
  console.log(`[DOLA CDP API] Data dir: ${DATA_DIR}`);
});
