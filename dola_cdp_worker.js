const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { archiveDownload } = require("./browser_download_reconcile");

function arg(name, fallback) {
  const idx = process.argv.indexOf(`--${name}`);
  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback;
}

function hasArg(name) {
  return process.argv.includes(`--${name}`);
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function writeJson(file, value) {
  ensureDir(path.dirname(file));
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function usage() {
  return `Usage:
  node dola_cdp_worker.js status [--port 9223]
  node dola_cdp_worker.js open --url https://www.dola.com/chat/ [--port 9223]
  node dola_cdp_worker.js inspect --taskDir <worker-task-dir> [--port 9223] [--tabId <target-id>]
  node dola_cdp_worker.js stage --taskDir <worker-task-dir> [--port 9223] [--newTab]
  node dola_cdp_worker.js prompt --taskDir <worker-task-dir> [--port 9223]
  node dola_cdp_worker.js duration [--duration 15] [--port 9223]
  node dola_cdp_worker.js ratio [--ratio 9:16] [--port 9223]
  node dola_cdp_worker.js candidates [--port 9223]
  node dola_cdp_worker.js drysubmit [--taskDir <worker-task-dir>] [--port 9223] [--injectPrompt]
  node dola_cdp_worker.js preflight --taskDir <worker-task-dir> [--injectPrompt] [--forceDuration 10] [--receipt <drysubmit-receipt-json>]
  node dola_cdp_worker.js submit --taskDir <worker-task-dir> [--port 9223] --confirm --forceDuration 10 [--injectPrompt]
  node dola_cdp_worker.js media [--port 9223]
  node dola_cdp_worker.js clickText --text 保存 [--port 9223] [--tabId <target-id>]
  node dola_cdp_worker.js save [--port 9223] [--tabId <target-id>]
  node dola_cdp_worker.js harvest --taskDir <worker-task-dir> [--port 9223] [--noArchive]

Modes:
  status   List CDP browser and tabs.
  open     Open or reuse a DOLA tab, then inspect the visible page.
  inspect  Read a prepared task package and inspect the DOLA tab.
  stage    Select video mode, upload task images, and paste the prompt.
  prompt   Paste only the prepared prompt into the current DOLA video composer.
  duration Select the video duration option if it is visible.
  ratio    Open the ratio menu and select a ratio if visible.
  candidates  Inspect likely generate/send buttons and network/API surfaces.
  drysubmit  Click send but abort chat/completion before it reaches DOLA, capturing full postData.
  preflight  Read drysubmit_receipt.json and prove the next submit is safe before spending quota.
  submit   Click the current composer send/generate button and capture Network API calls. Requires --confirm and a passing preflight_receipt.json.
           With --forceDuration, patches chat_ability.ability_param.duration before DOLA receives it.
           With --injectPrompt, patches the outgoing chat/completion text block to task prompt before DOLA receives it.
  media    Inspect video/source/link/media URLs currently present on the page.
  clickText  Click a visible element whose text exactly matches --text.
  save     Click the visible Save/保存 button after a generated video is open.
  harvest  Open a completed DOLA video in the page, download the mp4, and archive it to the queue.

This script does not click the final generate button.`;
}

function getJson(port, pathname) {
  return new Promise((resolve, reject) => {
    const req = http.get({
      host: "127.0.0.1",
      port,
      path: pathname,
      timeout: 2500,
    }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => {
        try {
          resolve(JSON.parse(body));
        } catch (error) {
          reject(new Error(`Invalid JSON from ${pathname}: ${error.message}`));
        }
      });
    });
    req.on("timeout", () => req.destroy(new Error(`Timed out connecting to CDP port ${port}`)));
    req.on("error", reject);
  });
}

function sanitizeUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    for (const key of Array.from(parsed.searchParams.keys())) {
      if (/token|bogus|device_id|web_id|tea_uuid|fp|uuid/i.test(key)) {
        parsed.searchParams.set(key, "[REDACTED]");
      }
    }
    return parsed.toString();
  } catch {
    return rawUrl.replace(/([?&](?:msToken|a_bogus|device_id|web_id|tea_uuid|fp|uuid)=[^&]+)/gi, (match) => {
      const sep = match[0];
      const key = match.slice(1).split("=")[0];
      return `${sep}${key}=[REDACTED]`;
    });
  }
}

function normalizedUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    const pathname = parsed.pathname.replace(/\/+$/, "") || "/";
    return `${parsed.origin}${pathname}${parsed.search}`;
  } catch {
    return rawUrl;
  }
}

function hostRoot(rawUrl) {
  try {
    return new URL(rawUrl).hostname.replace(/^www\./i, "").toLowerCase();
  } catch {
    return "";
  }
}

function isSameSite(rawUrl, preferredUrl) {
  const targetRoot = hostRoot(preferredUrl);
  const currentRoot = hostRoot(rawUrl);
  return Boolean(targetRoot && currentRoot && (currentRoot === targetRoot || currentRoot.endsWith(`.${targetRoot}`)));
}

function isChatHome(rawUrl, preferredUrl) {
  try {
    const parsed = new URL(rawUrl);
    const pathname = parsed.pathname.replace(/\/+$/, "") || "/";
    return isSameSite(rawUrl, preferredUrl) && pathname === "/chat" && !parsed.search;
  } catch {
    return false;
  }
}

function selectTargetTab(tabs, preferredUrl) {
  const pages = tabs.filter((candidate) => candidate.type === "page");
  const targetPages = pages.filter((candidate) => isSameSite(candidate.url || "", preferredUrl));
  const preferred = normalizedUrl(preferredUrl);
  return targetPages.find((candidate) => normalizedUrl(candidate.url || "") === preferred) ||
    targetPages.find((candidate) => isChatHome(candidate.url || "", preferredUrl)) ||
    targetPages[0] ||
    null;
}

function selectTargetTabById(tabs, tabId) {
  if (!tabId) return null;
  return tabs.find((candidate) => candidate.id === tabId) || null;
}

function readTaskPackage(taskDir) {
  if (!taskDir) return null;
  const taskPath = path.join(taskDir, "task.json");
  const promptPath = path.join(taskDir, "prompt.txt");
  if (!fs.existsSync(taskPath)) throw new Error(`task.json missing: ${taskPath}`);
  if (!fs.existsSync(promptPath)) throw new Error(`prompt.txt missing: ${promptPath}`);

  const task = JSON.parse(fs.readFileSync(taskPath, "utf8"));
  const prompt = fs.readFileSync(promptPath, "utf8");
  const files = [];
  const mainImage = path.join(taskDir, `${task.clipId}.png`);
  if (fs.existsSync(mainImage)) files.push(mainImage);
  if (Array.isArray(task.safeRefs)) {
    for (const ref of task.safeRefs) {
      if (!ref || !ref.file) continue;
      if (/\.(jpe?g|png|webp)$/i.test(ref.file) && fs.existsSync(ref.file) && fs.statSync(ref.file).isFile()) {
        files.push(ref.file);
      }
    }
  }

  return {
    prompt,
    taskDir,
    clipId: task.clipId,
    novel: task.novel,
    episode: task.episode,
    variant: task.variant || "default",
    promptLength: prompt.length,
    promptHasDurationToken: /(15\s*秒|10\s*秒|15s|10s|seconds?|时长精准)/i.test(prompt),
    files,
  };
}

function expectedAttachmentNames(task) {
  return (task?.files || []).map((file) => path.basename(file));
}

function attachmentNamesFromBody(body) {
  const attachments = body?.messages?.flatMap((message) => (
    message.content_block || []
  ).flatMap((block) => (
    block?.content?.attachment_block?.attachments || []
  ))) || [];
  return attachments
    .map((item) => item?.image?.name || item?.file?.name || item?.name || "")
    .filter(Boolean);
}

function textFromBody(body) {
  const textBlocks = [];
  for (const message of body?.messages || []) {
    for (const block of message.content_block || []) {
      const text = block?.content?.text_block?.text;
      if (typeof text === "string") textBlocks.push(text);
    }
  }
  return textBlocks[textBlocks.length - 1] || "";
}

function abilityParamFromBody(body) {
  try {
    return JSON.parse(body?.chat_ability?.ability_param || "{}");
  } catch {
    return {};
  }
}

function parseGenerationBody(capture) {
  const source = capture?.patchedPostData || capture?.postData || "";
  if (!source) return null;
  try {
    return JSON.parse(source);
  } catch {
    return null;
  }
}

function arraysEqual(left, right) {
  if (left.length !== right.length) return false;
  return left.every((item, index) => item === right[index]);
}

function buildDrySubmitPreflight(drySubmitResult, task, { injectPrompt = false, forceDuration = 0 } = {}) {
  const expectedAttachments = expectedAttachmentNames(task);
  const capture = drySubmitResult?.captures?.[0] || null;
  const body = parseGenerationBody(capture);
  const actualAttachments = attachmentNamesFromBody(body);
  const prompt = textFromBody(body);
  const taskPrompt = typeof task?.prompt === "string" ? task.prompt.trim() : "";
  const ability = abilityParamFromBody(body);
  const reasons = [];

  if (!drySubmitResult?.clickResult?.clicked) reasons.push(drySubmitResult?.clickResult?.reason || "send button was not clicked");
  if (!capture) reasons.push("no generation request captured");
  if (injectPrompt && !capture?.patchPreview?.promptInjected) reasons.push("prompt was not injected");
  if (injectPrompt && taskPrompt && prompt.trim() !== taskPrompt) reasons.push("injected prompt does not match current task prompt");
  if (expectedAttachments.length && !arraysEqual(actualAttachments, expectedAttachments)) {
    const missing = expectedAttachments.filter((name) => !actualAttachments.includes(name));
    const unexpected = actualAttachments.filter((name) => !expectedAttachments.includes(name));
    reasons.push(`attachment mismatch: missing=${missing.join(",") || "none"} unexpected=${unexpected.join(",") || "none"}`);
  }
  if (actualAttachments.some((name) => /mask|masked/i.test(name))) reasons.push("masked attachment name detected");
  if (forceDuration && Number(ability.duration) !== Number(forceDuration)) {
    reasons.push(`duration mismatch: expected ${forceDuration}, got ${ability.duration || "unknown"}`);
  }
  if (/(15\s*秒|10\s*秒|15s|10s|seconds?)/i.test(prompt)) reasons.push("prompt contains explicit duration token");
  if (drySubmitResult?.page?.hasPortraitBlock) reasons.push("current page still contains previous portrait-protection text; use a fresh conversation before submit");
  if (drySubmitResult?.page?.hasQuotaBlock) reasons.push("current page shows quota block");
  if (drySubmitResult?.page?.hasContentReject) reasons.push("current page shows content rejection");
  if (/草束|小型光源/.test(prompt)) reasons.push("prompt contains generic stale story props");

  return {
    ok: reasons.length === 0,
    reasons,
    promptInjected: Boolean(capture?.patchPreview?.promptInjected),
    expectedAttachments,
    actualAttachments,
    duration: ability.duration || null,
    promptHasDurationToken: /(15\s*秒|10\s*秒|15s|10s|seconds?)/i.test(prompt),
    pageFlags: {
      hasPortraitBlock: Boolean(drySubmitResult?.page?.hasPortraitBlock),
      hasQuotaBlock: Boolean(drySubmitResult?.page?.hasQuotaBlock),
      hasContentReject: Boolean(drySubmitResult?.page?.hasContentReject),
    },
  };
}

function receiptPathForMode(taskDir, mode) {
  if (!taskDir || !["stage", "drysubmit", "preflight", "submit", "harvest"].includes(mode)) return "";
  return path.join(taskDir, `${mode}_receipt.json`);
}

function writeModeReceipt(result) {
  const receiptPath = receiptPathForMode(result?.task?.taskDir, result?.mode);
  if (!receiptPath) return "";
  const next = { ...result, receiptPath };
  writeJson(receiptPath, next);
  return receiptPath;
}

function readRawTask(taskDir) {
  if (!taskDir) throw new Error("taskDir is required");
  const taskPath = path.join(taskDir, "task.json");
  if (!fs.existsSync(taskPath)) throw new Error(`task.json missing: ${taskPath}`);
  return JSON.parse(fs.readFileSync(taskPath, "utf8"));
}

function runDrySubmitReceiptPreflight({ taskDir, receiptPath = "", injectPrompt = false, forceDuration = 0 }) {
  const task = readTaskPackage(taskDir);
  const sourceReceipt = receiptPath || receiptPathForMode(taskDir, "drysubmit");
  if (!sourceReceipt || !fs.existsSync(sourceReceipt)) throw new Error(`drysubmit receipt missing: ${sourceReceipt}`);
  const receipt = JSON.parse(fs.readFileSync(sourceReceipt, "utf8"));
  const preflight = buildDrySubmitPreflight(receipt.drySubmitResult, task, { injectPrompt, forceDuration });
  return {
    ok: preflight.ok,
    safeToSubmit: preflight.ok,
    mode: "preflight",
    task: {
      taskDir: task.taskDir,
      clipId: task.clipId,
      novel: task.novel,
      episode: task.episode,
      promptLength: task.promptLength,
      promptHasDurationToken: task.promptHasDurationToken,
      variant: task.variant || "default",
      files: task.files,
    },
    sourceReceipt,
    drySubmitPreflight: preflight,
    nextAction: preflight.ok
      ? "Safe to run submit --confirm --forceDuration 10 when quota consumption is approved."
      : "Do not submit. Fix the listed preflight reasons and run drysubmit again.",
  };
}

function requireSubmitPreflight({ taskDir, preflightReceiptPath = "", injectPrompt = false, forceDuration = 0 }) {
  if (Number(forceDuration) !== 10) {
    throw new Error("submit requires --forceDuration 10 so browser generation uses the fixed production clip length.");
  }
  const receiptPath = preflightReceiptPath || receiptPathForMode(taskDir, "preflight");
  if (!receiptPath || !fs.existsSync(receiptPath)) throw new Error(`preflight receipt missing: ${receiptPath}`);
  const receipt = JSON.parse(fs.readFileSync(receiptPath, "utf8"));
  if (receipt.mode !== "preflight") throw new Error(`preflight receipt has unexpected mode: ${receipt.mode || "unknown"}`);
  if (!receipt.ok || !receipt.safeToSubmit) {
    const reasons = receipt.drySubmitPreflight?.reasons || [];
    throw new Error(`preflight receipt is not safe to submit: ${reasons.join("; ") || "unknown reason"}`);
  }
  const live = runDrySubmitReceiptPreflight({
    taskDir,
    receiptPath: receipt.sourceReceipt,
    injectPrompt,
    forceDuration,
  });
  if (!live.ok || !live.safeToSubmit) {
    const reasons = live.drySubmitPreflight?.reasons || [];
    throw new Error(`submit preflight failed: ${reasons.join("; ") || "unknown reason"}`);
  }
  return {
    ...live,
    gateReceiptPath: receiptPath,
  };
}

function applySafePortraitVariant(task) {
  if (!task) return task;
  return {
    ...task,
    variant: "safePortraitDeprecatedUsesPreparedRefs",
  };
}

class Cdp {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
    this.events = [];
    this.ws = null;
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("CDP WebSocket connect timeout")), 5000);
      this.ws.addEventListener("open", () => {
        clearTimeout(timeout);
        resolve();
      }, { once: true });
      this.ws.addEventListener("error", () => {
        clearTimeout(timeout);
        reject(new Error("CDP WebSocket connect error"));
      }, { once: true });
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

  close() {
    if (this.ws) this.ws.close();
  }
}

async function attachToDola(port, url, options = {}) {
  const version = await getJson(port, "/json/version");
  let tabs = await getJson(port, "/json/list");
  let tab = options.tabId ? selectTargetTabById(tabs, options.tabId) : options.newTab ? null : selectTargetTab(tabs, url);
  if (options.tabId && !tab) throw new Error(`No target tab found for --tabId ${options.tabId}.`);

  const cdp = new Cdp(version.webSocketDebuggerUrl);
  await cdp.connect();

  if (!tab) {
    const created = await cdp.send("Target.createTarget", { url });
    tabs = await getJson(port, "/json/list");
    tab = tabs.find((candidate) => candidate.id === created.targetId) ||
      selectTargetTab(tabs, url);
  }

  if (!tab) throw new Error(`No target tab found or created for ${url}.`);
  await cdp.send("Target.activateTarget", { targetId: tab.id });
  if (options.wide) {
    const windowInfo = await cdp.send("Browser.getWindowForTarget", { targetId: tab.id }).catch(() => null);
    if (windowInfo?.windowId) {
      await cdp.send("Browser.setWindowBounds", {
        windowId: windowInfo.windowId,
        bounds: { left: 0, top: 0, width: 1920, height: 1040, windowState: "normal" },
      }).catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  const attached = await cdp.send("Target.attachToTarget", { targetId: tab.id, flatten: true });
  const sessionId = attached.sessionId;
  await cdp.send("Runtime.enable", {}, sessionId);
  await cdp.send("Page.enable", {}, sessionId);
  return { cdp, sessionId, tab };
}

async function inspectPage(cdp, sessionId) {
  const expression = `(() => {
    const textOf = (node) => (node.innerText || node.textContent || "").trim().replace(/\\s+/g, " ");
    const controls = Array.from(document.querySelectorAll("button,[role=button],textarea,input,[contenteditable=true],select,a"))
      .slice(0, 160)
      .map((el) => ({
        tag: el.tagName.toLowerCase(),
        type: el.getAttribute("type") || "",
        role: el.getAttribute("role") || "",
        text: textOf(el).slice(0, 80),
        placeholder: el.getAttribute("placeholder") || "",
        aria: el.getAttribute("aria-label") || "",
        title: el.getAttribute("title") || "",
        href: el.href || "",
        disabled: !!el.disabled || el.getAttribute("aria-disabled") === "true",
        className: String(el.className || "").slice(0, 120),
        rect: (() => {
          const rect = el.getBoundingClientRect();
          return { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) };
        })(),
        visible: !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length),
      }));
    const bodyText = textOf(document.body);
    return {
      title: document.title,
      url: location.href,
      bodyText: bodyText.slice(0, 1200),
      bodyTail: bodyText.slice(-1200),
      hasReady: bodyText.includes('你的视频生成好啦'),
      hasWait: bodyText.includes('生成中') || bodyText.includes('请耐心等候') || bodyText.includes('预计等待'),
      hasPortraitBlock: bodyText.includes('肖像保护') || bodyText.includes('真实人物照片'),
      hasQuotaBlock: bodyText.includes('今日剩余 0') || bodyText.includes('额度不足') || bodyText.includes('生成次数已经达到上限'),
      hasContentReject: bodyText.includes('我暂时无法生成你要求的内容') || bodyText.includes('无法使用当前内容生成'),
      fileInputs: Array.from(document.querySelectorAll('input[type="file"]')).map((el) => ({
        accept: el.accept || "",
        multiple: !!el.multiple,
        visible: !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length),
      })),
      controls,
    };
  })()`;
  const result = await cdp.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId);
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.text || "Runtime.evaluate failed");
  return result.result.value;
}

async function wait(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function evaluateValue(cdp, sessionId, expression) {
  const result = await cdp.send("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true,
  }, sessionId);
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.text || "Runtime.evaluate failed");
  }
  return result.result.value;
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
    return {
      clicked: true,
      tag: clickable.tagName.toLowerCase(),
      matchedTag: target.tagName.toLowerCase(),
      text: targetText,
    };
  })()`);
}

async function clickByTextContains(cdp, sessionId, text) {
  return evaluateValue(cdp, sessionId, `(() => {
    const targetText = ${JSON.stringify(text)};
    const findCandidates = (selector) => Array.from(document.querySelectorAll(selector))
      .filter((el) => {
        const visible = !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
        const label = (el.innerText || el.textContent || '').trim().replace(/\\s+/g, ' ');
        return visible && label.includes(targetText);
      })
      .map((el) => {
        const rect = el.getBoundingClientRect();
        return { el, label: (el.innerText || el.textContent || '').trim().replace(/\\s+/g, ' '), rect };
      })
      .sort((a, b) => (a.label.length - b.label.length) || (b.rect.y - a.rect.y));
    const candidates = findCandidates('button,[role="button"],a');
    if (candidates.length === 0) candidates.push(...findCandidates('div,span'));
    const target = candidates[0];
    if (!target) return { clicked: false, reason: 'not found', text: targetText };
    const clickable = target.el.closest('button,[role="button"],a') || target.el;
    clickable.click();
    return {
      clicked: true,
      tag: clickable.tagName.toLowerCase(),
      matchedTag: target.el.tagName.toLowerCase(),
      text: target.label,
      rect: {
        x: Math.round(target.rect.x),
        y: Math.round(target.rect.y),
        width: Math.round(target.rect.width),
        height: Math.round(target.rect.height),
      },
    };
  })()`);
}

async function clickComposerToolByText(cdp, sessionId, text) {
  return evaluateValue(cdp, sessionId, `(() => {
    const targetText = ${JSON.stringify(text)};
    const aliases = {
      "视频生成": ["视频生成", "Create Video"],
      "更多": ["更多", "More"],
    };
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
      .map((el) => {
        const rect = el.getBoundingClientRect();
        return { el, label: (el.innerText || el.textContent || '').trim().replace(/\\s+/g, ' '), rect };
      })
      .sort((a, b) => b.rect.y - a.rect.y);
    const target = candidates[0];
    if (!target) return { clicked: false, reason: 'composer tool not found', text: targetText };
    const clickable = target.el.closest('button,[role="button"],a') || target.el;
    clickable.click();
    return {
      clicked: true,
      tag: clickable.tagName.toLowerCase(),
      matchedTag: target.el.tagName.toLowerCase(),
      text: target.label,
      rect: {
        x: Math.round(target.rect.x),
        y: Math.round(target.rect.y),
        width: Math.round(target.rect.width),
        height: Math.round(target.rect.height),
      },
      via: "composer-tool",
    };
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
        return { label: (el.innerText || el.textContent || '').trim().replace(/\\s+/g, ' '), rect };
      })
      .sort((a, b) => (a.label.length - b.label.length) || (b.rect.y - a.rect.y));
    const target = candidates[0];
    if (!target) return { found: false, reason: 'not found', text: targetText };
    return {
      found: true,
      text: target.label,
      rect: {
        x: Math.round(target.rect.x),
        y: Math.round(target.rect.y),
        width: Math.round(target.rect.width),
        height: Math.round(target.rect.height),
      },
      center: {
        x: Math.round(target.rect.x + target.rect.width / 2),
        y: Math.round(target.rect.y + target.rect.height / 2),
      },
    };
  })()`);
  if (!target.found) return { clicked: false, ...target };
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: target.center.x, y: target.center.y }, sessionId);
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: target.center.x, y: target.center.y, button: "left", clickCount: 1 }, sessionId);
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: target.center.x, y: target.center.y, button: "left", clickCount: 1 }, sessionId);
  return { clicked: true, text: target.text, rect: target.rect, center: target.center, via: "mouse" };
}

async function setFirstFileInput(cdp, sessionId, files) {
  let queryResult = null;
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const documentResult = await cdp.send("DOM.getDocument", { depth: -1, pierce: true }, sessionId);
    queryResult = await cdp.send("DOM.querySelectorAll", {
      nodeId: documentResult.root.nodeId,
      selector: 'input[type="file"]',
    }, sessionId);
    if (queryResult.nodeIds && queryResult.nodeIds.length > 0) break;
    await wait(500);
  }
  if (!queryResult?.nodeIds || queryResult.nodeIds.length === 0) {
    const page = await inspectPage(cdp, sessionId).catch(() => null);
    const suffix = page ? ` title=${JSON.stringify(page.title)} url=${JSON.stringify(page.url)} tail=${JSON.stringify(page.bodyTail.slice(-180))}` : "";
    throw new Error(`No input[type=file] found.${suffix}`);
  }
  const nodeId = queryResult.nodeIds[0];
  await cdp.send("DOM.setFileInputFiles", { nodeId, files }, sessionId);
  return { nodeId, fileCount: files.length };
}

async function selectDuration(cdp, sessionId, duration) {
  const wanted = String(duration);
  let openResult = await clickByText(cdp, sessionId, "时长");
  if (!openResult.clicked) {
    openResult = await clickByText(cdp, sessionId, "Duration");
  }
  if (!openResult.clicked) {
    openResult = await mouseClickByText(cdp, sessionId, "10s", true);
  }
  if (!openResult.clicked) {
    openResult = await clickByText(cdp, sessionId, "10s");
  }
  if (!openResult.clicked) {
    openResult = await clickByTextContains(cdp, sessionId, "10s");
  }
  await wait(500);
  let selectResult = await mouseClickByText(cdp, sessionId, `${wanted}s`, true);
  if (!selectResult.clicked) {
    selectResult = await clickByText(cdp, sessionId, `${wanted}s`);
  }
  if (!selectResult.clicked) {
    selectResult = await clickByTextContains(cdp, sessionId, `${wanted}s`);
  }
  if (!selectResult.clicked) {
    selectResult = await clickByText(cdp, sessionId, wanted);
  }
  await wait(500);
  const page = await inspectPage(cdp, sessionId);
  return { openResult, selectResult, page };
}

function durationPagePatchSource(duration) {
  const target = String(duration || "10");
  return `(() => {
    const targetDuration = ${JSON.stringify(target)};
    if (window.__DOLA_DURATION_PATCH_TARGET__ === targetDuration && window.__DOLA_DURATION_PATCH_INSTALLED__) {
      return { installed: true, targetDuration, reused: true };
    }
    window.__DOLA_DURATION_PATCH_TARGET__ = targetDuration;
    window.__DOLA_DURATION_PATCH_INSTALLED__ = true;
    const durationOption = { show_name: targetDuration + "s", value: targetDuration, is_default: true, sub_display: "" };

    function forceSkillPack(json) {
      const meta = json && json.data && json.data.video_generation && json.data.video_generation.meta;
      if (!meta) return false;
      let changed = false;
      const option = Array.isArray(meta.option_list) && meta.option_list.find((item) => item && item.value === "duration");
      if (option) {
        option.options = [durationOption];
        changed = true;
      }
      if (meta.model_capability && typeof meta.model_capability === "object") {
        for (const capability of Object.values(meta.model_capability)) {
          if (capability && Array.isArray(capability.supported_durations)) {
            capability.supported_durations = [targetDuration];
            changed = true;
          }
        }
      }
      return changed;
    }

    function forceActionBar(value, seen = new Set()) {
      if (!value || typeof value !== "object" || seen.has(value)) return false;
      seen.add(value);
      let changed = false;
      if (Array.isArray(value)) {
        for (const item of value) changed = forceActionBar(item, seen) || changed;
        return changed;
      }
      if ((value.label === "时长" || value.label === "鏃堕暱") && Array.isArray(value.option_list)) {
        value.option_list = [{ id: 1, display_text: targetDuration + "s", message_text: "", option_key: targetDuration }];
        changed = true;
      }
      for (const key of Object.keys(value)) {
        const child = value[key];
        if (typeof child === "string" && (child.includes("时长") || child.includes("鏃堕暱"))) {
          try {
            const parsed = JSON.parse(child);
            if (forceActionBar(parsed)) {
              value[key] = JSON.stringify(parsed);
              changed = true;
            }
          } catch (_) {}
        } else {
          changed = forceActionBar(child, seen) || changed;
        }
      }
      return changed;
    }

    function forceDurationPayload(value, seen = new Set()) {
      if (!value || typeof value !== "object" || seen.has(value)) return false;
      seen.add(value);
      let changed = false;
      if (Array.isArray(value)) {
        for (const item of value) changed = forceDurationPayload(item, seen) || changed;
        return changed;
      }
      for (const key of Object.keys(value)) {
        const child = value[key];
        if (/duration|time_duration|video_duration/i.test(key) && (child === "15" || child === 15 || child === "10" || child === 10 || child === "5" || child === 5)) {
          value[key] = typeof child === "number" ? Number(targetDuration) : targetDuration;
          changed = true;
        } else if (child && typeof child === "object") {
          changed = forceDurationPayload(child, seen) || changed;
        }
      }
      return changed;
    }

    async function patchedResponse(response, patcher) {
      try {
        const text = await response.clone().text();
        const json = JSON.parse(text);
        const changed = patcher(json);
        if (!changed) return response;
        return new Response(JSON.stringify(json), {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        });
      } catch (_) {
        return response;
      }
    }

    const originalFetch = window.__DOLA_DURATION_ORIGINAL_FETCH__ || window.fetch;
    window.__DOLA_DURATION_ORIGINAL_FETCH__ = originalFetch;
    window.fetch = async function patchedDolaDurationFetch(input, init) {
      const url = typeof input === "string" ? input : (input && input.url) || "";
      let nextInit = init;
      if (url.includes("/chat/completion") && init && typeof init.body === "string") {
        try {
          const body = JSON.parse(init.body);
          if (forceDurationPayload(body)) nextInit = { ...init, body: JSON.stringify(body) };
        } catch (_) {}
      }
      const response = await originalFetch.call(this, input, nextInit);
      if (url.includes("/samantha/skill/pack")) return patchedResponse(response, forceSkillPack);
      if (url.includes("/alice/slot/action_bar_v3/get_item_conf")) return patchedResponse(response, forceActionBar);
      return response;
    };
    return { installed: true, targetDuration, reused: false };
  })()`;
}

async function installDurationPagePatch(cdp, sessionId, duration) {
  const target = Number(duration);
  if (!Number.isFinite(target) || target <= 0) return { skipped: true, reason: "duration patch disabled" };
  const source = durationPagePatchSource(String(target));
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source }, sessionId);
  const currentPageResult = await evaluateValue(cdp, sessionId, source);
  await cdp.send("Page.reload", { ignoreCache: true }, sessionId).catch(() => {});
  await wait(3500);
  const afterReloadResult = await evaluateValue(cdp, sessionId, `(() => ({ installed: !!window.__DOLA_DURATION_PATCH_INSTALLED__, targetDuration: window.__DOLA_DURATION_PATCH_TARGET__ || "" }))()`);
  return { installed: true, targetDuration: String(target), currentPageResult, afterReloadResult };
}

async function fillPrompt(cdp, sessionId, prompt) {
  const focusResult = await evaluateValue(cdp, sessionId, `(() => {
    const prompt = ${JSON.stringify(prompt)};
    const visible = (el) => !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
    const editorCandidates = Array.from(document.querySelectorAll('[role="textbox"],[contenteditable="true"]'))
      .filter((el) => {
        if (!visible(el)) return false;
        const rect = el.getBoundingClientRect();
        if (rect.width < 240 || rect.height < 24) return false;
        if (rect.y < window.innerHeight - 360) return false;
        const label = (el.innerText || el.textContent || el.getAttribute('aria-label') || '').trim();
        const className = String(el.className || '');
        return /描述你想要的视频|发消息/.test(label) || /editor|container/i.test(className) || label.length > 20;
      })
      .sort((a, b) => b.getBoundingClientRect().y - a.getBoundingClientRect().y);
    const textbox = editorCandidates[0];
    const textarea = Array.from(document.querySelectorAll('textarea'))
      .filter((el) => {
        if (!visible(el)) return false;
        const rect = el.getBoundingClientRect();
        const placeholder = el.getAttribute('placeholder') || '';
        return rect.width >= 240 && rect.height >= 24 && (
          placeholder.includes('发消息') ||
          /message/i.test(placeholder) ||
          placeholder === ''
        );
      })
      .sort((a, b) => b.getBoundingClientRect().y - a.getBoundingClientRect().y)[0];
    const target = textbox || textarea;
    if (!target) return { focused: false, reason: 'textbox not found' };
    target.focus();
    target.click();
    if (target.tagName === 'TEXTAREA') {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(target, '');
      target.dispatchEvent(new Event('input', { bubbles: true }));
    } else {
      target.textContent = '';
      target.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward', data: null }));
    }
    return {
      focused: true,
      tag: target.tagName.toLowerCase(),
      role: target.getAttribute('role') || '',
      contentEditable: target.getAttribute('contenteditable') || '',
      className: String(target.className || '').slice(0, 120),
      promptLength: prompt.length
    };
  })()`);
  if (!focusResult.focused) return focusResult;
  await cdp.send("Input.insertText", { text: prompt }, sessionId);
  await wait(300);
  const verify = await evaluateValue(cdp, sessionId, `(() => {
    const visible = (el) => !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
    const nodes = Array.from(document.querySelectorAll('[role="textbox"],[contenteditable="true"],textarea'))
      .filter(visible)
      .map((el) => ({
        tag: el.tagName.toLowerCase(),
        role: el.getAttribute('role') || '',
        placeholder: el.getAttribute('placeholder') || '',
        length: (el.value || el.innerText || el.textContent || '').length,
        preview: (el.value || el.innerText || el.textContent || '').slice(0, 80),
      }));
    return nodes;
  })()`);
  return { filled: true, focusResult, verify };
}

async function stageTask(cdp, sessionId, task, options = {}) {
  const durationPatchResult = await installDurationPagePatch(cdp, sessionId, options.duration || "10");
  await wait(1500);
  const beforeVideoClick = await inspectPage(cdp, sessionId);
  let videoClick = await clickComposerToolByText(cdp, sessionId, "视频生成");
  if (!videoClick.clicked) {
    const moreClick = await clickComposerToolByText(cdp, sessionId, "更多");
    await wait(500);
    const menuVideoClick = await clickComposerToolByText(cdp, sessionId, "视频生成");
    videoClick = {
      ...menuVideoClick,
      viaMoreMenu: moreClick,
    };
  }
  if (!videoClick.clicked && !beforeVideoClick.fileInputs.length) {
    videoClick = await clickByText(cdp, sessionId, "视频生成");
  }
  await wait(1200);
  const durationResult = {
    patch: durationPatchResult,
    ui: await selectDuration(cdp, sessionId, options.duration || "10"),
  };
  const uploadResult = await setFirstFileInput(cdp, sessionId, task.files);
  await wait(1800);
  const promptResult = await fillPrompt(cdp, sessionId, task.prompt);
  await wait(800);
  const page = await inspectPage(cdp, sessionId);
  return {
    videoClick,
    durationResult,
    uploadResult,
    promptResult,
    page,
  };
}

async function selectRatio(cdp, sessionId, ratio) {
  const openResult = await clickByText(cdp, sessionId, "比例");
  await wait(500);
  const selectResult = await clickByText(cdp, sessionId, ratio);
  await wait(500);
  const page = await inspectPage(cdp, sessionId);
  return { openResult, selectResult, page };
}

async function inspectCandidates(cdp, sessionId) {
  return evaluateValue(cdp, sessionId, `(() => {
    const visible = (el) => !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
    const textOf = (el) => (el.innerText || el.textContent || '').trim().replace(/\\s+/g, ' ');
    const describe = (el) => {
      const rect = el.getBoundingClientRect();
      return {
        tag: el.tagName.toLowerCase(),
        text: textOf(el).slice(0, 120),
        aria: el.getAttribute('aria-label') || '',
        title: el.getAttribute('title') || '',
        type: el.getAttribute('type') || '',
        role: el.getAttribute('role') || '',
        disabled: !!el.disabled || el.getAttribute('aria-disabled') === 'true',
        className: String(el.className || '').slice(0, 160),
        html: el.outerHTML.slice(0, 300),
        rect: {
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        },
      };
    };
    const buttons = Array.from(document.querySelectorAll('button,[role="button"]'))
      .filter(visible)
      .map(describe);
    const composerButtons = buttons.filter((item) => item.rect.y > window.innerHeight - 260 || item.rect.x > window.innerWidth - 560);
    const scripts = Array.from(document.scripts).map((script) => script.src).filter(Boolean).slice(-50);
    const performanceUrls = performance.getEntriesByType('resource')
      .map((entry) => entry.name)
      .filter((name) => /chat|completion|video|upload|generate|seedance|dola|doubao|tos|api/i.test(name))
      .slice(-100);
    return {
      location: location.href,
      viewport: { width: window.innerWidth, height: window.innerHeight },
      composerButtons,
      buttons,
      scripts,
      performanceUrls,
    };
  })()`);
}

async function inspectMedia(cdp, sessionId) {
  return evaluateValue(cdp, sessionId, `(() => {
    const attrs = (el) => ({
      tag: el.tagName.toLowerCase(),
      text: (el.innerText || el.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 160),
      src: el.currentSrc || el.src || '',
      href: el.href || '',
      poster: el.poster || '',
      download: el.getAttribute('download') || '',
      type: el.getAttribute('type') || '',
      aria: el.getAttribute('aria-label') || '',
      title: el.getAttribute('title') || '',
    });
    const mediaNodes = Array.from(document.querySelectorAll('video,source,a,img,button')).map(attrs)
      .filter((item) => /video|mp4|tos|download|下载|播放|生成|open|url/i.test(JSON.stringify(item)));
    const resources = performance.getEntriesByType('resource')
      .map((entry) => entry.name)
      .filter((name) => /mp4|video|tos|download|generate|seedance|dola|doubao|chat|completion/i.test(name))
      .slice(-200);
    return {
      location: location.href,
      title: document.title,
      mediaNodes,
      resources,
    };
  })()`);
}

async function harvestPageVideo(cdp, sessionId) {
  const before = await evaluateValue(cdp, sessionId, `(() => {
    const text = (document.body.innerText || '').replace(/\\s+/g, ' ');
    const visible = (el) => !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
    const videoUrls = Array.from(document.querySelectorAll('video,source'))
      .map((el) => el.currentSrc || el.src || '')
      .filter(Boolean);
    const playTargets = Array.from(document.querySelectorAll('button,[role="button"],[class*="play"],[class*="Play"],img'))
      .filter((el) => visible(el))
      .map((el) => {
        const rect = el.getBoundingClientRect();
        return {
          tag: el.tagName.toLowerCase(),
          text: (el.innerText || el.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 80),
          aria: el.getAttribute('aria-label') || '',
          title: el.getAttribute('title') || '',
          className: String(el.className || '').slice(0, 160),
          src: el.currentSrc || el.src || '',
          rect: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
        };
      })
      .filter((item) => /播放|play|cover|video|flow-image/i.test(JSON.stringify(item)) && item.rect.width > 80 && item.rect.height > 80 && !/passport|avatar/i.test(item.src || ""))
      .sort((a, b) => a.rect.y - b.rect.y);
    return {
      location: location.href,
      title: document.title,
      hasReady: text.includes('你的视频生成好啦'),
      hasPortraitBlock: text.includes('肖像保护') || text.includes('真实人物照片'),
      hasQuotaBlock: text.includes('今日剩余 0') || text.includes('额度不足') || text.includes('生成次数已经达到上限'),
      hasContentReject: text.includes('我暂时无法生成你要求的内容') || text.includes('无法使用当前内容生成'),
      videoUrls,
      playTargets,
    };
  })()`);

  if (!before.videoUrls.length && before.playTargets.length) {
    await evaluateValue(cdp, sessionId, `(() => {
      const visible = (el) => !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
      const targets = Array.from(document.querySelectorAll('button,[role="button"],[class*="play"],[class*="Play"],img'))
        .filter((el) => visible(el))
        .map((el) => {
          const rect = el.getBoundingClientRect();
          return { el, rect, text: (el.innerText || el.textContent || '').trim(), aria: el.getAttribute('aria-label') || '', title: el.getAttribute('title') || '', className: String(el.className || ''), src: el.currentSrc || el.src || '' };
        })
        .filter((item) => /播放|play|cover|video|flow-image/i.test([item.text, item.aria, item.title, item.className, item.src].join(' ')) && item.rect.width > 80 && item.rect.height > 80 && !/passport|avatar/i.test(item.src || ""))
        .sort((a, b) => a.rect.y - b.rect.y);
      const target = targets[targets.length - 1];
      if (!target) return { clicked: false };
      target.el.scrollIntoView({ block: 'center', inline: 'center' });
      target.el.click();
      return { clicked: true };
    })()`);
    await wait(1500);
  }

  const after = await inspectMedia(cdp, sessionId);
  const urls = []
    .concat(before.videoUrls || [])
    .concat((after.mediaNodes || []).flatMap((node) => [node.src, node.href, node.poster]).filter(Boolean))
    .concat(after.resources || []);
  const videoUrl = urls.find((candidate) => /mime_type=video_mp4|video_mp4|\.mp4|download=true/i.test(candidate)) || "";
  return { before, after, videoUrl };
}

async function downloadUrlToFile(url, file) {
  if (!url) throw new Error("video url is required");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const response = await fetch(url);
  if (!response.ok) throw new Error(`download failed: HTTP ${response.status}`);
  const buffer = Buffer.from(await response.arrayBuffer());
  fs.writeFileSync(file, buffer);
  return { file, size: buffer.length };
}

async function harvestTaskVideo(cdp, sessionId, taskDir, options = {}) {
  const task = readRawTask(taskDir);
  const harvested = await harvestPageVideo(cdp, sessionId);
  if (!harvested.videoUrl) {
    return {
      ok: false,
      archived: false,
      reason: harvested.before.hasPortraitBlock ? "portrait_block_or_prompt_rejected" : "video_url_not_found",
      harvested,
    };
  }
  const downloadsRoot = path.join("/home/ubuntu/dola-server", "downloads", task.worker || "unknown-worker");
  const safeNovel = String(task.novel || "novel").replace(/[\\/:*?"<>|]/g, "_");
  const safeEpisode = String(task.episode || "episode").replace(/[\\/:*?"<>|]/g, "_");
  const rawFile = path.join(downloadsRoot, `${safeNovel}_${safeEpisode}_${task.clipId}_raw.mp4`);
  const downloaded = await downloadUrlToFile(harvested.videoUrl, rawFile);
  if (options.noArchive) {
    return { ok: true, archived: false, downloaded, harvested };
  }
  const root = "/home/ubuntu/dola-server";
  const archived = archiveDownload({
    taskDir,
    downloadFile: rawFile,
    accountsPath: path.join(root, "10_浏览器生成_DOLA", "accounts.json"),
    queuePath: path.join(root, "10_浏览器生成_DOLA", "queue", `${task.novel}_${task.episode}.queue.json`),
  });
  return {
    ok: true,
    archived: true,
    downloaded,
    output: archived.output,
    queueStatus: archived.item.status,
    harvested,
  };
}

async function clickComposerSend(cdp, sessionId) {
  return evaluateValue(cdp, sessionId, `(() => {
    const visible = (el) => !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
    const textOf = (el) => (el.innerText || el.textContent || '').trim().replace(/\\s+/g, ' ');
    const disabled = (el) => !!el.disabled || el.getAttribute('aria-disabled') === 'true';
    const allButtons = Array.from(document.querySelectorAll('button,[role="button"]'))
      .filter((el) => visible(el))
      .map((el) => {
        const rect = el.getBoundingClientRect();
        return { el, rect, text: textOf(el), aria: el.getAttribute('aria-label') || '', title: el.getAttribute('title') || '', disabled: disabled(el) };
      })
      .filter((item) => item.rect.width > 0 && item.rect.height > 0);
    const composerButtons = allButtons
      .filter((item) => item.rect.y > window.innerHeight - 180 && item.rect.width >= 28 && item.rect.width <= 60 && item.rect.height >= 28 && item.rect.height <= 60)
      .sort((a, b) => a.rect.x - b.rect.x);
    const target = composerButtons[composerButtons.length - 1];
    const candidates = composerButtons.map(({rect,text,aria,title,disabled}) => ({
      rect: {x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height)},
      text,
      aria,
      title,
      disabled,
    }));
    if (!target) return { clicked: false, reason: 'composer send button not found', buttons: allButtons.map(({rect,text,aria,title,disabled}) => ({rect,text,aria,title,disabled})) };
    if (target.disabled) {
      return {
        clicked: false,
        reason: 'composer send button is disabled',
        target: {
          text: target.text,
          aria: target.aria,
          title: target.title,
          disabled: target.disabled,
          rect: {x: Math.round(target.rect.x), y: Math.round(target.rect.y), width: Math.round(target.rect.width), height: Math.round(target.rect.height)},
        },
        candidates,
      };
    }
    target.el.click();
    return {
      clicked: true,
      text: target.text,
      aria: target.aria,
      title: target.title,
      disabled: target.disabled,
      rect: {
        x: Math.round(target.rect.x),
        y: Math.round(target.rect.y),
        width: Math.round(target.rect.width),
        height: Math.round(target.rect.height),
      },
      candidates,
    };
  })()`);
}

function patchDurationInPostData(postData, duration) {
  const body = JSON.parse(postData);
  let patched = false;
  if (body.chat_ability && typeof body.chat_ability.ability_param === "string") {
    const ability = JSON.parse(body.chat_ability.ability_param);
    if (ability.duration !== duration) {
      ability.duration = duration;
      body.chat_ability.ability_param = JSON.stringify(ability);
      patched = true;
    }
  }
  if (forceDurationFields(body, duration)) patched = true;
  return { postData: JSON.stringify(body), patched };
}

function patchPromptInPostData(postData, prompt) {
  const body = JSON.parse(postData);
  if (!prompt) return { postData, patched: false, originalText: null, patchedText: null };
  const textBlocks = [];
  for (const message of body.messages || []) {
    for (const block of message.content_block || []) {
      const textBlock = block?.content?.text_block;
      if (textBlock && typeof textBlock.text === "string") textBlocks.push(textBlock);
    }
  }
  const target = textBlocks[textBlocks.length - 1];
  if (!target) return { postData, patched: false, originalText: null, patchedText: null };
  const originalText = target.text;
  target.text = prompt;
  return {
    postData: JSON.stringify(body),
    patched: originalText !== prompt,
    originalText,
    patchedText: prompt,
  };
}

function patchPostData(postData, { forceDuration = 0, prompt = "" } = {}) {
  let nextPostData = postData;
  const result = {
    durationPatched: false,
    promptInjected: false,
    originalText: null,
    patchedTextPreview: "",
    originalAbilityParam: null,
    patchedAbilityParam: null,
  };
  if (forceDuration) {
    const durationResult = patchDurationInPostData(nextPostData, forceDuration);
    nextPostData = durationResult.postData;
    result.durationPatched = durationResult.patched;
  }
  if (prompt) {
    const promptResult = patchPromptInPostData(nextPostData, prompt);
    nextPostData = promptResult.postData;
    result.promptInjected = promptResult.patched || promptResult.patchedText === prompt;
    result.originalText = promptResult.originalText;
    result.patchedTextPreview = (promptResult.patchedText || "").slice(0, 240);
  }
  try { result.originalAbilityParam = JSON.parse(JSON.parse(postData).chat_ability.ability_param); } catch { result.originalAbilityParam = null; }
  try { result.patchedAbilityParam = JSON.parse(JSON.parse(nextPostData).chat_ability.ability_param); } catch { result.patchedAbilityParam = null; }
  return { postData: nextPostData, ...result };
}

function forceDurationFields(value, duration, seen = new Set()) {
  if (!value || typeof value !== "object" || seen.has(value)) return false;
  seen.add(value);
  let changed = false;
  if (Array.isArray(value)) {
    for (const item of value) changed = forceDurationFields(item, duration, seen) || changed;
    return changed;
  }
  for (const key of Object.keys(value)) {
    const child = value[key];
    if (/duration|time_duration|video_duration/i.test(key) && (child === 15 || child === "15" || child === 10 || child === "10" || child === 5 || child === "5")) {
      value[key] = typeof child === "number" ? duration : String(duration);
      changed = true;
    } else if (child && typeof child === "object") {
      changed = forceDurationFields(child, duration, seen) || changed;
    }
  }
  return changed;
}

function toBase64Utf8(text) {
  return Buffer.from(text, "utf8").toString("base64");
}

function looksLikeGenerationPost(request) {
  const postData = request.postData || "";
  const url = request.url || "";
  return request.method === "POST" && (
    /\/chat\/completion/i.test(url) ||
    /chat_ability|attachment_block|seedance|生成视频|video/i.test(postData)
  );
}

async function submitAndCapture(cdp, sessionId, options = {}) {
  const { forceDuration = 0, injectPrompt = false, prompt = "" } = options;
  await cdp.send("Network.enable", {}, sessionId);
  if (forceDuration || injectPrompt) {
    await cdp.send("Fetch.enable", {
      patterns: [
        { urlPattern: "*://www.dola.com/*", requestStage: "Request" },
      ],
    }, sessionId);
  }
  const before = cdp.events.length;
  const clickResult = await clickComposerSend(cdp, sessionId);
  const patchedRequests = [];
  if (forceDuration || injectPrompt) {
    const deadline = Date.now() + 10000;
    const handled = new Set();
    while (Date.now() < deadline && patchedRequests.length === 0) {
      const paused = cdp.events.slice(before)
        .filter((event) => event.sessionId === sessionId && event.method === "Fetch.requestPaused")
        .map((event) => event.params)
        .filter((params) => !handled.has(params.requestId));
      for (const item of paused) {
        handled.add(item.requestId);
        if (!looksLikeGenerationPost(item.request)) {
          await cdp.send("Fetch.continueRequest", { requestId: item.requestId }, sessionId);
          continue;
        }
        const originalPostData = item.request.postData || "";
        let nextPostData = originalPostData;
        let patchResult = null;
        try {
          patchResult = patchPostData(originalPostData, { forceDuration, prompt: injectPrompt ? prompt : "" });
          nextPostData = patchResult.postData;
        } catch (_) {}
        await cdp.send("Fetch.continueRequest", {
          requestId: item.requestId,
          postData: toBase64Utf8(nextPostData),
        }, sessionId);
        patchedRequests.push({
          requestId: item.requestId,
          url: sanitizeUrl(item.request.url),
          patched: Boolean(patchResult?.durationPatched || patchResult?.promptInjected),
          durationPatched: Boolean(patchResult?.durationPatched),
          promptInjected: Boolean(patchResult?.promptInjected),
          originalText: patchResult?.originalText || null,
          patchedTextPreview: patchResult?.patchedTextPreview || "",
          originalAbilityParam: patchResult?.originalAbilityParam || null,
          patchedAbilityParam: patchResult?.patchedAbilityParam || null,
        });
      }
      if (patchedRequests.length === 0) await wait(200);
    }
    await cdp.send("Fetch.disable", {}, sessionId).catch(() => {});
  }
  await wait(12000);
  const events = cdp.events.slice(before).filter((event) => event.sessionId === sessionId);
  const requests = events
    .filter((event) => event.method === "Network.requestWillBeSent")
    .map((event) => event.params.request)
    .filter((request) => /chat|completion|video|generate|upload|seedance|doubao|dola|conversation|message/i.test(request.url))
    .map((request) => ({
      method: request.method,
      url: sanitizeUrl(request.url),
      headers: Object.fromEntries(Object.entries(request.headers || {}).filter(([key]) => !/cookie|authorization|token/i.test(key))),
      hasPostData: !!request.postData,
      postDataPreview: request.postData ? request.postData.slice(0, 1200) : "",
    }));
  const responses = events
    .filter((event) => event.method === "Network.responseReceived")
    .map((event) => event.params.response)
    .filter((response) => /chat|completion|video|generate|upload|seedance|doubao|dola|conversation|message/i.test(response.url))
    .map((response) => ({
      status: response.status,
      mimeType: response.mimeType,
      url: sanitizeUrl(response.url),
    }));
  const page = await inspectPage(cdp, sessionId);
  const generationRequests = requests.filter((request) => (
    request.method === "POST" && /\/chat\/completion(?:\?|$)/i.test(request.url)
  ));
  const verificationReasons = [];
  if (!clickResult.clicked) verificationReasons.push(clickResult.reason || "send button was not clicked");
  if (generationRequests.length === 0) verificationReasons.push("no POST /chat/completion request captured");
  if (injectPrompt && !patchedRequests.some((request) => request.promptInjected)) verificationReasons.push("prompt was not injected into POST /chat/completion");
  return {
    clickResult,
    forceDuration,
    injectPrompt,
    patchedRequests,
    requests,
    responses,
    page,
    generationRequests,
    verified: clickResult.clicked && generationRequests.length > 0 && (!injectPrompt || patchedRequests.some((request) => request.promptInjected)),
    verificationReasons,
  };
}

async function drySubmitCapture(cdp, sessionId, options = {}) {
  const { injectPrompt = false, prompt = "", forceDuration = 0 } = options;
  await cdp.send("Fetch.enable", {
    patterns: [
      { urlPattern: "*://www.dola.com/*", requestStage: "Request" },
    ],
  }, sessionId);
  const before = cdp.events.length;
  const clickResult = await clickComposerSend(cdp, sessionId);
  const paused = [];
  const deadline = Date.now() + 10000;
  const handled = new Set();
  while (Date.now() < deadline && paused.length === 0) {
    const events = cdp.events.slice(before).filter((event) => event.sessionId === sessionId && event.method === "Fetch.requestPaused");
    for (const event of events) {
      const params = event.params;
      if (handled.has(params.requestId)) continue;
      handled.add(params.requestId);
      if (looksLikeGenerationPost(params.request)) {
        paused.push(params);
      } else {
        await cdp.send("Fetch.continueRequest", { requestId: params.requestId }, sessionId).catch(() => {});
      }
    }
    if (paused.length === 0) await wait(200);
  }
  for (const item of paused) {
    await cdp.send("Fetch.failRequest", { requestId: item.requestId, errorReason: "Aborted" }, sessionId).catch(() => {});
  }
  await cdp.send("Fetch.disable", {}, sessionId).catch(() => {});
  const captures = paused.map((item) => ({
    requestId: item.requestId,
    method: item.request.method,
    url: sanitizeUrl(item.request.url),
    postData: item.request.postData || "",
    patchedPostData: (() => {
      if (!injectPrompt && !forceDuration) return "";
      try { return patchPostData(item.request.postData || "", { forceDuration, prompt: injectPrompt ? prompt : "" }).postData; } catch { return ""; }
    })(),
    patchPreview: (() => {
      if (!injectPrompt && !forceDuration) return null;
      try {
        const patch = patchPostData(item.request.postData || "", { forceDuration, prompt: injectPrompt ? prompt : "" });
        return {
          durationPatched: patch.durationPatched,
          promptInjected: patch.promptInjected,
          originalText: patch.originalText,
          patchedTextPreview: patch.patchedTextPreview,
          originalAbilityParam: patch.originalAbilityParam,
          patchedAbilityParam: patch.patchedAbilityParam,
        };
      } catch {
        return null;
      }
    })(),
    postDataLength: (item.request.postData || "").length,
  }));
  const page = await inspectPage(cdp, sessionId);
  return { clickResult, captures, page };
}

async function main() {
  const mode = process.argv[2] || "status";
  if (hasArg("help") || hasArg("h")) {
    console.log(usage());
    return;
  }

  const port = Number(arg("port", 9223));
  const url = arg("url", "https://www.dola.com/chat/");
  const taskDir = arg("taskDir", "");
  const ratio = arg("ratio", "9:16");
  const duration = arg("duration", "10");
  const confirmed = hasArg("confirm");
  const safePortrait = hasArg("safePortrait");
  const forceDuration = Number(arg("forceDuration", "0"));
  const injectPrompt = hasArg("injectPrompt");
  const newTab = hasArg("newTab");
  const tabId = arg("tabId", "");
  const noArchive = hasArg("noArchive");
  const wide = hasArg("wide");
  const clickText = arg("text", "");
  const receiptPath = arg("receipt", "");

  if (!["status", "open", "inspect", "stage", "prompt", "duration", "ratio", "candidates", "drysubmit", "preflight", "submit", "media", "clickText", "save", "harvest"].includes(mode)) {
    throw new Error(`Unknown mode: ${mode}\n${usage()}`);
  }

  if (mode === "preflight") {
    const result = runDrySubmitReceiptPreflight({
      taskDir,
      receiptPath,
      injectPrompt,
      forceDuration,
    });
    const savedPath = writeModeReceipt(result);
    if (savedPath) result.receiptPath = savedPath;
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) process.exitCode = 1;
    return;
  }

  if (mode === "submit" && !confirmed) {
    throw new Error("submit requires --confirm because it consumes one DOLA/Doubao generation quota.");
  }
  const submitPreflight = mode === "submit" ? requireSubmitPreflight({
    taskDir,
    preflightReceiptPath: receiptPath,
    injectPrompt,
    forceDuration,
  }) : null;

  const version = await getJson(port, "/json/version");
  const tabs = await getJson(port, "/json/list");

  if (mode === "status") {
    console.log(JSON.stringify({
      ok: true,
      port,
      browser: version.Browser,
      tabs: tabs.map((tab) => ({
        id: tab.id,
        type: tab.type,
        title: tab.title,
        url: tab.url,
      })),
    }, null, 2));
    return;
  }

  const task = safePortrait ? applySafePortraitVariant(readTaskPackage(taskDir)) : readTaskPackage(taskDir);
  const { cdp, sessionId, tab } = await attachToDola(port, url, { newTab, tabId, wide });
  try {
    const staged = mode === "stage" ? await stageTask(cdp, sessionId, task, { duration }) : null;
    const promptOnly = mode === "prompt" ? await fillPrompt(cdp, sessionId, task.prompt) : null;
    const durationResult = mode === "duration" ? await selectDuration(cdp, sessionId, duration) : null;
    const ratioResult = mode === "ratio" ? await selectRatio(cdp, sessionId, ratio) : null;
    const candidates = mode === "candidates" ? await inspectCandidates(cdp, sessionId) : null;
    const media = mode === "media" ? await inspectMedia(cdp, sessionId) : null;
    const clickTextResult = mode === "clickText" ? await mouseClickByText(cdp, sessionId, clickText || "保存") : null;
    const saveResult = mode === "save" ? await mouseClickByText(cdp, sessionId, "保存") : null;
    if (mode === "save" && saveResult && !saveResult.clicked) {
      saveResult.fallback = await mouseClickByText(cdp, sessionId, "Save");
    }
    if (clickTextResult || saveResult) {
      await wait(5000);
    }
    const harvestResult = mode === "harvest" ? await harvestTaskVideo(cdp, sessionId, taskDir, { noArchive }) : null;
    const drySubmitResult = mode === "drysubmit" ? await drySubmitCapture(cdp, sessionId, {
      forceDuration,
      injectPrompt,
      prompt: task?.prompt || "",
    }) : null;
    const submitResult = mode === "submit" ? await submitAndCapture(cdp, sessionId, {
      forceDuration,
      injectPrompt,
      prompt: task?.prompt || "",
    }) : null;
    const page = staged ? staged.page : durationResult ? durationResult.page : ratioResult ? ratioResult.page : drySubmitResult ? drySubmitResult.page : submitResult ? submitResult.page : await inspectPage(cdp, sessionId);
    const taskSummary = task ? {
      taskDir: task.taskDir,
      clipId: task.clipId,
      novel: task.novel,
      episode: task.episode,
      promptLength: task.promptLength,
      promptHasDurationToken: task.promptHasDurationToken,
      variant: task.variant || "default",
      files: task.files,
    } : null;
    const drySubmitPreflight = drySubmitResult ? buildDrySubmitPreflight(drySubmitResult, task, { injectPrompt, forceDuration }) : null;
    const verifiedSubmit = mode !== "submit" || !submitResult || submitResult.verified;
    const verifiedDrySubmit = mode !== "drysubmit" || !drySubmitPreflight || drySubmitPreflight.ok;
    const result = {
      ok: verifiedSubmit && verifiedDrySubmit,
      port,
      mode,
      tab: {
        id: tab.id,
        title: tab.title,
        url: tab.url,
      },
      task: taskSummary,
      staged,
      promptOnly,
      durationResult,
      ratioResult,
      candidates,
      media,
      clickTextResult,
      saveResult,
      harvestResult,
      drySubmitResult,
      drySubmitPreflight,
      submitPreflight,
      submitResult,
      page,
      nextAction: mode === "submit" && verifiedSubmit ? "Generation was submitted. Save captured requests for API reconstruction and monitor/download the result." : "Use this inspection to build the upload/generation step. This script has not clicked generate.",
    };
    const receiptPath = writeModeReceipt(result);
    if (receiptPath) result.receiptPath = receiptPath;
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) process.exitCode = 1;
  } finally {
    cdp.close();
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(JSON.stringify({
      ok: false,
      error: error.message,
    }, null, 2));
    process.exitCode = 1;
  });
}

module.exports = {
  attachmentNamesFromBody,
  buildDrySubmitPreflight,
  expectedAttachmentNames,
  looksLikeGenerationPost,
  parseGenerationBody,
  receiptPathForMode,
  requireSubmitPreflight,
  runDrySubmitReceiptPreflight,
  textFromBody,
  writeModeReceipt,
};
