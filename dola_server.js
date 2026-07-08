/**
 * DOLA CDP API Server ????????????????
 * ??? Chrome ??????????????HTTP API ??ToonFlow vendor ???
 *
 * ???:
 *   GET  /health                    ?????????
 *   POST /video/generate            ??????????????
 *   GET  /video/status/:taskId      ????????????
 *   GET  /video/result/:taskId      ??????????? (base64)
 *
 * ??????:
 *   node dola_server.js --port 18762 --cdp-port 9223
 */

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { spawn, execSync } = require("node:child_process");
const WebSocket = (function () {
  try { return require("ws"); } catch { return null; }
})();

// ???? ?????? ????????????????????????????????????????????????????????????????????????????????????????????????????
function arg(name, fallback) {
  const idx = process.argv.indexOf(`--${name}`);
  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback;
}

const PORT = Number(arg("port", "18762"));
const CDP_PORT = Number(arg("cdp-port", "9223"));
const DOLA_URL = arg("url", "https://www.dola.com/chat/");
// Chinese text constants (as Unicode escapes to avoid encoding issues)
const CN_VIDEO_READY = "\u4f60\u7684\u89c6\u9891\u751f\u6210\u597d\u5566";
const CN_GENERATING = "\u751f\u6210\u4e2d";
const CN_PATIENT_WAIT = "\u8bf7\u8010\u5fc3\u7b49\u5019";
const CN_ESTIMATED_WAIT = "\u9884\u8ba1\u7b49\u5f85";
const CN_PORTRAIT = "\u8096\u50cf\u4fdd\u62a4";
const CN_REAL_PERSON = "\u771f\u5b9e\u4eba\u7269\u7167\u7247";
const CN_QUOTA_ZERO = "\u4eca\u65e5\u5269\u4f59 0";
const CN_QUOTA_LOW = "\u989d\u5ea6\u4e0d\u8db3";
const CN_QUOTA_MAX = "\u751f\u6210\u6b21\u6570\u5df2\u7ecf\u8fbe\u5230\u4e0a\u9650";
const CN_CONTENT_REJECT_1 = "\u6211\u6682\u65f6\u65e0\u6cd5\u751f\u6210\u4f60\u8981\u6c42\u7684\u5185\u5bb9";
const CN_CONTENT_REJECT_2 = "\u65e0\u6cd5\u4f7f\u7528\u5f53\u524d\u5185\u5bb9\u751f\u6210";
const CN_DURATION = "\u65f6\u957f";
const CN_VIDEO_GEN = "\u89c6\u9891\u751f\u6210";
const CN_MORE = "\u66f4\u591a";
const DATA_DIR = arg("data-dir", "/home/ubuntu/dola-worker");
const VIDEO_DOWNLOAD_DIR = path.join(DATA_DIR, "downloads");

// ???? ????????? ????????????????????????????????????????????????????????????????????????????????????????????
fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(VIDEO_DOWNLOAD_DIR, { recursive: true });

// ???? ?????? ????????????????????????????????????????????????????????????????????????????????????????????????????
const tasks = new Map(); // taskId ??{ status, prompt, imagePaths, result, error, createdAt, videoUrl, videoBase64 }

let nextTaskId = 1;

// ???? CDP ?????????????????????????????????????????????????????????????????????????????????????????????????????
class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
    this.events = [];
    this.ws = null;
  }

  async connect() {
    if (!WebSocket) throw new Error("ws module not installed. Run: npm install ws");
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("CDP WebSocket connect timeout")), 5000);
      this.ws.addEventListener("open", () => { clearTimeout(timeout); resolve(); }, { once: true });
      this.ws.addEventListener("error", (e) => { clearTimeout(timeout); reject(new Error("CDP WebSocket connect error: " + e.message)); }, { once: true });
    });
    this.ws.addEventListener("message", (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.message}${msg.error.data ? `: ${msg.error.data}` : ""}`));
        else resolve(msg.result);
      } else if (msg.method) {
        this.events.push(msg);
      }
    });
  }

  send(method, params = {}, sessionId = undefined) {
    const id = this.nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify(payload));
    });
  }

  close() { if (this.ws) this.ws.close(); }
}

// ???? ?????? ????????????????????????????????????????????????????????????????????????????????????????????????????
function getJson(port, pathname) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: "127.0.0.1", port, path: pathname, timeout: 2500 }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => {
        try { resolve(JSON.parse(body)); } catch (e) { reject(new Error(`Invalid JSON from ${pathname}: ${e.message}`)); }
      });
    });
    req.on("timeout", () => req.destroy(new Error(`Timed out connecting to CDP port ${port}`)));
    req.on("error", reject);
  });
}

async function wait(ms) { await new Promise((r) => setTimeout(r, ms)); }

async function evaluateValue(cdp, sessionId, expression) {
  const result = await cdp.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId);
  if (result.exceptionDetails) {
    const text = result.exceptionDetails.text || "Runtime.evaluate failed";
    const desc = result.exceptionDetails.exception?.description || result.exceptionDetails.exception?.value || "";
    throw new Error(`${text}: ${String(desc).slice(0, 500)}`);
  }
  return result.result.value;
}

async function inspectPage(cdp, sessionId) {
  const expression = `(() => {
    const textOf = (node) => (node.innerText || node.textContent || "").trim().replace(/\\s+/g, " ");
    const bodyText = textOf(document.body);
    return {
      title: document.title,
      url: location.href,
      hasReady: bodyText.includes('\u4f60\u7684\u89c6\u9891\u751f\u6210\u597d\u5566'),
      hasWait: bodyText.includes('\u751f\u6210\u4e2d') || bodyText.includes('\u8bf7\u8010\u5fc3\u7b49\u5019') || bodyText.includes('\u9884\u8ba1\u7b49\u5f85'),
      hasPortraitBlock: bodyText.includes('\u8096\u50cf\u4fdd\u62a4') || bodyText.includes('\u771f\u5b9e\u4eba\u7269\u7167\u7247'),
      hasQuotaBlock: bodyText.includes('\u4eca\u65e5\u5269\u4f59 0') || bodyText.includes('\u989d\u5ea6\u4e0d\u8db3') || bodyText.includes('\u751f\u6210\u6b21\u6570\u5df2\u7ecf\u8fbe\u5230\u4e0a\u9650'),
      hasContentReject: bodyText.includes('\u6211\u6682\u65f6\u65e0\u6cd5\u751f\u6210\u4f60\u8981\u6c42\u7684\u5185\u5bb9') || bodyText.includes('\u65e0\u6cd5\u4f7f\u7528\u5f53\u524d\u5185\u5bb9\u751f\u6210'),
      fileInputs: Array.from(document.querySelectorAll('input[type="file"]')).map((el) => ({
        accept: el.accept || "", multiple: !!el.multiple,
        visible: !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length),
      })),
    };
  })()`;
  return evaluateValue(cdp, sessionId, expression);
}

// ???? Chrome ??? ??????????????????????????????????????????????????????????????????????????????????????????????
let chromeProcess = null;
let xvfbProcess = null;

function startXvfb() {
  try {
    xvfbProcess = spawn("Xvfb", [":99", "-screen", "0", "1920x1080x24"], {
      detached: true,
      stdio: "ignore",
    });
    process.env.DISPLAY = ":99";
    console.log("[Xvfb] Started on display :99");
  } catch (e) {
    console.log("[Xvfb] Already running or failed:", e.message);
    process.env.DISPLAY = ":99";
  }
}

function startChrome() {
  const args = [
    "--headless=new",
    "--no-sandbox",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--remote-debugging-port=" + CDP_PORT,
    "--remote-debugging-address=127.0.0.1",
    "--window-size=1920,1080",
    "--disable-blink-features=AutomationControlled",
    "--user-data-dir=" + path.join(DATA_DIR, "chrome-profile"),
    DOLA_URL,
  ];
  chromeProcess = spawn("google-chrome", args, {
    detached: true,
    stdio: "ignore",
    env: { ...process.env, DISPLAY: process.env.DISPLAY || ":99" },
  });
  console.log("[Chrome] Started with CDP port", CDP_PORT);
}

async function ensureChrome() {
  try {
    await getJson(CDP_PORT, "/json/version");
    return; // Chrome already running
  } catch {
    // Chrome not running, start it
    if (!process.env.DISPLAY) startXvfb();
    startChrome();
    // Wait for CDP to be ready
    for (let i = 0; i < 30; i++) {
      await wait(1000);
      try {
        const v = await getJson(CDP_PORT, "/json/version");
        console.log("[Chrome] CDP ready:", v.Browser);
        return;
      } catch {}
    }
    throw new Error("Chrome CDP did not become ready after 30s");
  }
}

// ???? DOLA ??????????????????????????????????????????????????????????????????????????????????????????????

async function attachToDola() {
  await ensureChrome();
  const version = await getJson(CDP_PORT, "/json/version");
  let tabs = await getJson(CDP_PORT, "/json/list");

  // Find or create DOLA tab
  let tab = tabs.find((t) => t.type === "page" && t.url && t.url.includes("dola.com"));
  const cdp = new CdpClient(version.webSocketDebuggerUrl);
  await cdp.connect();

  if (!tab) {
    await cdp.send("Target.createTarget", { url: DOLA_URL });
    await wait(3000);
    tabs = await getJson(CDP_PORT, "/json/list");
    tab = tabs.find((t) => t.type === "page" && t.url && t.url.includes("dola.com"));
  }
  if (!tab) throw new Error("No DOLA tab found or created");

  await cdp.send("Target.activateTarget", { targetId: tab.id });
  const attached = await cdp.send("Target.attachToTarget", { targetId: tab.id, flatten: true });
  const sessionId = attached.sessionId;
  await cdp.send("Runtime.enable", {}, sessionId);
  await cdp.send("Page.enable", {}, sessionId);
  return { cdp, sessionId, tab };
}

async function clickByText(cdp, sessionId, text) {
  return evaluateValue(cdp, sessionId, `(() => {
    const targetText = ${JSON.stringify(text)};
    const findCandidates = (selector) => Array.from(document.querySelectorAll(selector))
      .filter((el) => {
        const visible = !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
        const label = (el.innerText || el.textContent || '').trim().replace(/\\s+/g, ' ');
        return visible && label === targetText;
      });
    const candidates = findCandidates('button,[role="button"],a');
    if (candidates.length === 0) candidates.push(...findCandidates('div,span'));
    const target = candidates[0];
    if (!target) return { clicked: false, reason: 'not found', text: targetText };
    const clickable = target.closest('button,[role="button"],a') || target;
    clickable.click();
    return { clicked: true, tag: clickable.tagName.toLowerCase(), text: targetText };
  })()`);
}

async function clickByTextContains(cdp, sessionId, text) {
  return evaluateValue(cdp, sessionId, `(() => {
    const targetText = ${JSON.stringify(text)};
    const candidates = Array.from(document.querySelectorAll('button,[role="button"],a,div,span'))
      .filter((el) => {
        const visible = !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
        const label = (el.innerText || el.textContent || '').trim().replace(/\\s+/g, ' ');
        return visible && label.includes(targetText);
      })
      .sort((a, b) => (a.innerText.length - b.innerText.length));
    const target = candidates[0];
    if (!target) return { clicked: false, reason: 'not found', text: targetText };
    const clickable = target.closest('button,[role="button"],a') || target;
    clickable.click();
    return { clicked: true, tag: clickable.tagName.toLowerCase(), text: targetText };
  })()`);
}

async function mouseClickByText(cdp, sessionId, text, contains = false) {
  const target = await evaluateValue(cdp, sessionId, `(() => {
    const targetText = ${JSON.stringify(text)};
    const contains = ${JSON.stringify(contains)};
    const candidates = Array.from(document.querySelectorAll('button,[role="button"],a,div,span'))
      .filter((el) => {
        const visible = !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
        const label = (el.innerText || el.textContent || '').trim().replace(/\\s+/g, ' ');
        return visible && (contains ? label.includes(targetText) : label === targetText);
      })
      .map((el) => {
        const rect = el.getBoundingClientRect();
        return { label: (el.innerText || el.textContent || '').trim(), rect };
      })
      .sort((a, b) => (a.label.length - b.label.length));
    const target = candidates[0];
    if (!target) return { found: false };
    return {
      found: true,
      center: { x: Math.round(target.rect.x + target.rect.width / 2), y: Math.round(target.rect.y + target.rect.height / 2) },
    };
  })()`);
  if (!target.found) return { clicked: false };
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: target.center.x, y: target.center.y }, sessionId);
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: target.center.x, y: target.center.y, button: "left", clickCount: 1 }, sessionId);
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: target.center.x, y: target.center.y, button: "left", clickCount: 1 }, sessionId);
  return { clicked: true };
}

async function setFirstFileInput(cdp, sessionId, files) {
  for (let attempt = 0; attempt < 16; attempt++) {
    const doc = await cdp.send("DOM.getDocument", { depth: -1, pierce: true }, sessionId);
    const query = await cdp.send("DOM.querySelectorAll", { nodeId: doc.root.nodeId, selector: 'input[type="file"]' }, sessionId);
    if (query.nodeIds && query.nodeIds.length > 0) {
      await cdp.send("DOM.setFileInputFiles", { nodeId: query.nodeIds[0], files }, sessionId);
      return { fileCount: files.length };
    }
    await wait(500);
  }
  throw new Error("No input[type=file] found");
}

async function fillPrompt(cdp, sessionId, prompt) {
  const focusResult = await evaluateValue(cdp, sessionId, `(() => {
    const visible = (el) => !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
    const editorCandidates = Array.from(document.querySelectorAll('[role="textbox"],[contenteditable="true"]'))
      .filter((el) => {
        if (!visible(el)) return false;
        const rect = el.getBoundingClientRect();
        if (rect.width < 240 || rect.height < 24) return false;
        if (rect.y < window.innerHeight - 360) return false;
        return true;
      })
      .sort((a, b) => b.getBoundingClientRect().y - a.getBoundingClientRect().y);
    const target = editorCandidates[0];
    if (!target) return { focused: false, reason: 'textbox not found' };
    target.focus();
    target.click();
    target.textContent = '';
    target.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward', data: null }));
    return { focused: true };
  })()`);
  if (!focusResult.focused) return focusResult;
  await cdp.send("Input.insertText", { text: prompt }, sessionId);
  await wait(300);
  return { filled: true };
}

async function clickComposerSend(cdp, sessionId) {
  return evaluateValue(cdp, sessionId, `(() => {
    const visible = (el) => !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
    const allButtons = Array.from(document.querySelectorAll('button,[role="button"]'))
      .filter(visible)
      .map((el) => {
        const rect = el.getBoundingClientRect();
        return { el, rect, text: (el.innerText || '').trim() };
      });
    const composerButtons = allButtons
      .filter((item) => item.rect.y > window.innerHeight - 180 && item.rect.width >= 28 && item.rect.width <= 60 && item.rect.height >= 28 && item.rect.height <= 60)
      .sort((a, b) => a.rect.x - b.rect.x);
    const target = composerButtons[composerButtons.length - 1];
    if (!target) return { clicked: false, reason: 'send button not found' };
    if (target.el.disabled || target.el.getAttribute('aria-disabled') === 'true') return { clicked: false, reason: 'send button disabled' };
    target.el.click();
    return { clicked: true };
  })()`);
}

async function selectDuration(cdp, sessionId, duration) {
  const wanted = String(duration);
  let openResult = await clickByText(cdp, sessionId, "Duration");
  if (!openResult.clicked) openResult = await clickByText(cdp, sessionId, "Duration");
  if (!openResult.clicked) openResult = await mouseClickByText(cdp, sessionId, "10s", true);
  await wait(500);
  let selectResult = await mouseClickByText(cdp, sessionId, `${wanted}s`, true);
  if (!selectResult.clicked) selectResult = await clickByText(cdp, sessionId, `${wanted}s`);
  if (!selectResult.clicked) selectResult = await clickByTextContains(cdp, sessionId, `${wanted}s`);
  await wait(500);
  return { openResult, selectResult };
}

async function clickComposerToolByText(cdp, sessionId, text) {
  return evaluateValue(cdp, sessionId, `(() => {
    const targetText = ${JSON.stringify(text)};
    const aliases = { "??????": ["??????", "Create Video"], "???": ["???", "More"] };
    const targetTexts = aliases[targetText] || [targetText];
    const bottomCutoff = window.innerHeight - 260;
    const candidates = Array.from(document.querySelectorAll('button,[role="button"],a,div,span'))
      .filter((el) => {
        const visible = !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
        const label = (el.innerText || el.textContent || '').trim().replace(/\\s+/g, ' ');
        if (!visible || !targetTexts.includes(label)) return false;
        const rect = el.getBoundingClientRect();
        return rect.y >= bottomCutoff && rect.width >= 24 && rect.height >= 20;
      })
      .sort((a, b) => b.getBoundingClientRect().y - a.getBoundingClientRect().y);
    const target = candidates[0];
    if (!target) return { clicked: false, reason: 'not found' };
    const clickable = target.closest('button,[role="button"],a') || target;
    clickable.click();
    return { clicked: true };
  })()`);
}

// ???? ???????????????????????????????????????????????????????????????????????????????????????????????????

async function generateVideo(taskId, { prompt, imageBase64List, duration = 10 }) {
  const task = tasks.get(taskId);
  if (!task) return;

  try {
    task.status = "browser_connecting";
    console.log(`[Task ${taskId}] Connecting to Chrome CDP...`);
    const { cdp, sessionId, tab } = await attachToDola();
    console.log(`[Task ${taskId}] Connected to tab: ${tab.title} (${tab.url})`);

    try {
      // ?????????
      await wait(2000);
      console.log(`[Task ${taskId}] Inspecting page...`);
      let page = await inspectPage(cdp, sessionId);
      console.log(`[Task ${taskId}] Page: title="${page.title}", hasReady=${page.hasReady}, hasQuota=${page.hasQuotaBlock}`);

      // ???????????
      if (page.hasQuotaBlock) {
        throw new Error("DOLA quota exhausted");
      }

      task.status = "staging";

      // 1. ???"??????"
      let videoClick = await clickComposerToolByText(cdp, sessionId, "Create Video");
      if (!videoClick.clicked) {
        const moreClick = await clickComposerToolByText(cdp, sessionId, "More");
        await wait(500);
        videoClick = await clickComposerToolByText(cdp, sessionId, "Create Video");
      }
      console.log(`[Task ${taskId}] Video click:`, JSON.stringify(videoClick));
      await wait(1200);

      // 2. ??????
      const durResult = await selectDuration(cdp, sessionId, duration);
      console.log(`[Task ${taskId}] Duration:`, JSON.stringify(durResult));
      await wait(500);

      // 3. ????????
      if (imageBase64List && imageBase64List.length > 0) {
        const imagePaths = [];
        for (let i = 0; i < imageBase64List.length; i++) {
          const imgPath = path.join(VIDEO_DOWNLOAD_DIR, `${taskId}_ref_${i}.jpg`);
          fs.writeFileSync(imgPath, Buffer.from(imageBase64List[i].replace(/^data:image\/[^;]+;base64,/, ""), "base64"));
          imagePaths.push(imgPath);
        }
        await setFirstFileInput(cdp, sessionId, imagePaths);
        await wait(1800);
      }

      // 4. ????????
      const promptResult = await fillPrompt(cdp, sessionId, prompt);
      console.log(`[Task ${taskId}] Prompt fill:`, JSON.stringify(promptResult));
      await wait(800);

      // 4.5 ??????????
      const preSendPage = await inspectPage(cdp, sessionId);
      console.log(`[Task ${taskId}] Pre-send page: title="${preSendPage.title}"`);

      task.status = "submitting";

      // 5. ???????
      const clickResult = await clickComposerSend(cdp, sessionId);
      if (!clickResult.clicked) {
        throw new Error("Failed to click send button: " + (clickResult.reason || ""));
      }

      task.status = "generating";
      task.submittedAt = new Date().toISOString();

      // 6. ????????????????????? 20 ?????
      const maxWaitMs = 20 * 60 * 1000;
      const startTime = Date.now();
      let videoUrl = "";

      while (Date.now() - startTime < maxWaitMs) {
        await wait(10000); // ??10 ????????
        const elapsed = Math.floor((Date.now() - startTime) / 1000);
        console.log(`[Task ${taskId}] Polling... ${elapsed}s elapsed`);

        const pageState = await inspectPage(cdp, sessionId);

        if (pageState.hasQuotaBlock) {
          throw new Error("Quota exhausted during generation");
        }
        if (pageState.hasContentReject) {
          throw new Error("Content rejected by DOLA");
        }
        if (pageState.hasPortraitBlock) {
          throw new Error("Portrait protection triggered");
        }

        if (pageState.hasReady) {
          // ?????????????????URL
          const mediaResult = await evaluateValue(cdp, sessionId, `(() => {
            const videoUrls = Array.from(document.querySelectorAll('video,source'))
              .map((el) => el.currentSrc || el.src || '')
              .filter(Boolean);
            const resources = performance.getEntriesByType('resource')
              .map((entry) => entry.name)
              .filter((name) => /mp4|video_mp4|download/i.test(name));
            return {
              videoUrls,
              resources,
              bodyTail: (document.body.innerText || '').slice(-500),
            };
          })()`);

          const allUrls = [].concat(mediaResult.videoUrls || []).concat(mediaResult.resources || []);
          videoUrl = allUrls.find((u) => /\.mp4|video_mp4|download=true/i.test(u)) || "";

          if (videoUrl) {
            console.log(`[Task ${taskId}] Video URL found: ${videoUrl.slice(0, 100)}...`);
            break;
          }
        }
      }

      if (!videoUrl) {
        throw new Error("Video generation timed out after 20 minutes");
      }

      // 7. ??????
      task.status = "downloading";
      const videoPath = path.join(VIDEO_DOWNLOAD_DIR, `${taskId}.mp4`);

      const response = await fetch(videoUrl);
      if (!response.ok) throw new Error(`Download failed: HTTP ${response.status}`);
      const buffer = Buffer.from(await response.arrayBuffer());
      fs.writeFileSync(videoPath, buffer);

      task.status = "completed";
      task.videoUrl = videoUrl;
      task.videoPath = videoPath;
      task.videoBase64 = buffer.toString("base64");
      task.completedAt = new Date().toISOString();
      console.log(`[Task ${taskId}] COMPLETED: ${buffer.length} bytes`);

    } finally {
      cdp.close();
    }
  } catch (error) {
    console.error(`[Task ${taskId}] FAILED:`, error.message, error.stack);
    task.status = "failed";
    task.error = error.message + (error.stack ? "\n" + error.stack.split("\n").slice(0, 5).join("\n") : "");
    task.failedAt = new Date().toISOString();
  }
}

// ???? HTTP ???????????????????????????????????????????????????????????????????????????????????????????????????

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch (e) { reject(e); }
    });
    req.on("error", reject);
  });
}

function corsHeaders(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
}

const server = http.createServer(async (req, res) => {
  corsHeaders(res);
  if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return; }

  try {
    const url = new URL(req.url, "http://localhost");
    const pathname = url.pathname;

    // GET /health
    if (req.method === "GET" && pathname === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, port: PORT, cdpPort: CDP_PORT }));
      return;
    }

    // GET /browser/status
    if (req.method === "GET" && pathname === "/browser/status") {
      let chromeOk = false;
      let tabs = [];
      try {
        const v = await getJson(CDP_PORT, "/json/version");
        chromeOk = true;
        tabs = (await getJson(CDP_PORT, "/json/list")).filter((t) => t.type === "page");
      } catch {}
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ chromeRunning: chromeOk, tabs: tabs.map((t) => ({ title: t.title, url: t.url })) }));
      return;
    }

    // GET /screenshot - ??????????????
    if (req.method === "GET" && pathname === "/screenshot") {
      try {
        const { cdp, sessionId, tab } = await attachToDola();
        try {
          const screenshot = await cdp.send("Page.captureScreenshot", { format: "jpeg", quality: 80 }, sessionId);
          res.writeHead(200, { "content-type": "image/jpeg" });
          res.end(Buffer.from(screenshot.data, "base64"));
        } finally {
          cdp.close();
        }
      } catch (e) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: e.message }));
      }
      return;
    }

    // GET /page/text - ????????????
    if (req.method === "GET" && pathname === "/page/text") {
      try {
        const { cdp, sessionId, tab } = await attachToDola();
        try {
          const text = await evaluateValue(cdp, sessionId, `(() => {
            return {
              url: location.href,
              title: document.title,
              bodyText: (document.body.innerText || "").slice(0, 3000),
              buttons: Array.from(document.querySelectorAll("button,[role=button]"))
                .filter(el => el.offsetWidth || el.offsetHeight)
                .map(el => ({ text: (el.innerText || "").trim().slice(0, 50), disabled: el.disabled || el.getAttribute("aria-disabled") === "true" }))
                .filter(b => b.text)
                .slice(0, 30),
            };
          })()`);
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(text, null, 2));
        } finally {
          cdp.close();
        }
      } catch (e) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: e.message }));
      }
      return;
    }

    // POST /video/generate
    if (req.method === "POST" && pathname === "/video/generate") {
      const body = await readRequestBody(req);
      if (!body.prompt) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "prompt is required" }));
        return;
      }

      const taskId = String(nextTaskId++);
      tasks.set(taskId, {
        id: taskId,
        status: "queued",
        prompt: body.prompt,
        duration: body.duration || 10,
        imageCount: (body.imageBase64List || []).length,
        createdAt: new Date().toISOString(),
      });

      // ??????????
      generateVideo(taskId, {
        prompt: body.prompt,
        imageBase64List: body.imageBase64List || [],
        duration: body.duration || 10,
      });

      res.writeHead(202, { "content-type": "application/json" });
      res.end(JSON.stringify({ taskId, status: "queued" }));
      return;
    }

    // GET /video/status/:taskId
    if (req.method === "GET" && pathname.startsWith("/video/status/")) {
      const taskId = pathname.split("/video/status/")[1];
      const task = tasks.get(taskId);
      if (!task) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "task not found" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        taskId: task.id,
        status: task.status,
        error: task.error || null,
        createdAt: task.createdAt,
        completedAt: task.completedAt || null,
      }));
      return;
    }

    // GET /video/result/:taskId
    if (req.method === "GET" && pathname.startsWith("/video/result/")) {
      const taskId = pathname.split("/video/result/")[1];
      const task = tasks.get(taskId);
      if (!task) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "task not found" }));
        return;
      }
      if (task.status !== "completed") {
        res.writeHead(409, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "task not completed", status: task.status }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        taskId: task.id,
        status: "completed",
        videoBase64: task.videoBase64,
        videoSize: task.videoBase64 ? task.videoBase64.length : 0,
      }));
      return;
    }

    // 404
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not found", path: pathname }));
  } catch (error) {
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: error.message }));
  }
});

// ???? ??? ????????????????????????????????????????????????????????????????????????????????????????????????????????????
async function main() {
  // ??? Chrome ???
  await ensureChrome();

  // ??? ws ???????????
  try { require("ws"); } catch {
    console.log("[Setup] Installing ws module...");
    execSync("npm install ws", { cwd: DATA_DIR, stdio: "inherit" });
  }

  server.listen(PORT, "0.0.0.0", () => {
    console.log(`[DOLA CDP API] Listening on http://0.0.0.0:${PORT}`);
    console.log(`[DOLA CDP API] Chrome CDP on port ${CDP_PORT}`);
    console.log(`[DOLA CDP API] Data dir: ${DATA_DIR}`);
  });
}

main().catch((err) => {
  console.error("[FATAL]", err.message);
  process.exit(1);
});
