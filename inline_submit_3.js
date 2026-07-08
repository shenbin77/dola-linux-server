// Auto-generated inline submit script
const http = require("http");
const fs = require("fs");
const path = require("path");
const WebSocket = require("ws");

const PORT = 9223;
const TASK_DIR = "/home/ubuntu/dola-server/inbox/dola-account-01/task_3";
const DURATION = 5;
const PROMPT = "Dark fantasy Chinese xianxia animation, close-up of a luminous white jade silkworm emerging from a cracked ancient altar, soft blue-white glow illuminating the dark cave, the cultivator reaches out with trembling hands, magical particles floating, 9:16 vertical format, high detail anime style";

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
  let r = await evaluate(`(() => {
    const btns = [...document.querySelectorAll("button,[role=button],div,span")];
    const targets = btns.filter(el => {
      const label = (el.innerText || el.textContent || "").trim();
      return (label === "Create Video" || label === "视频生成") && el.offsetWidth > 0;
    });
    if (targets.length === 0) return { clicked: false, reason: "not found" };
    const target = targets[targets.length - 1];
    target.click();
    return { clicked: true, text: target.innerText.trim() };
  })()`, sid);
  console.log("[inline] Create Video click: " + JSON.stringify(r.result.value));
  await sleep(2000);

  // Step 1b: Select "Seedance 2.0" from the dropdown
  console.log("[inline] Step 1b: Select Seedance 2.0...");
  r = await evaluate(`(() => {
    const btns = [...document.querySelectorAll("button,[role=button],div,span,li")];
    const targets = btns.filter(el => {
      const label = (el.innerText || el.textContent || "").trim();
      return (label === "Seedance 2.0" || label === "Seedance" || (label.includes("Seedance") && label.length < 30)) && el.offsetWidth > 0 && el.offsetWidth < 300 && el.offsetHeight < 100;
    });
    if (targets.length === 0) return { clicked: false, reason: "Seedance option not found" };
    targets[0].click();
    return { clicked: true, text: targets[0].innerText.trim() };
  })()`, sid);
  console.log("[inline] Seedance select: " + JSON.stringify(r.result.value));
  await sleep(2000);

  // Step 2: Upload reference images if any
  const imagePaths = taskJson.imagePaths || [];
  if (imagePaths.length > 0) {
    console.log("[inline] Step 2: Upload " + imagePaths.length + " images...");
    // Set files via DOM
    r = await evaluate(`(() => {
      const inputs = [...document.querySelectorAll('input[type="file"]')];
      return { count: inputs.length, accept: inputs[0]?.accept || "" };
    })()`, sid);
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
  r = await evaluate(`(() => {
    const tas = [...document.querySelectorAll("textarea")];
    const target = tas.find(t => t.offsetWidth > 0 && (t.placeholder || "").includes("Describe")) || tas.find(t => t.offsetWidth > 0);
    if (!target) {
      const editable = document.querySelector("div[contenteditable=true]");
      if (editable && editable.offsetWidth > 0) {
        editable.innerText = "Dark fantasy Chinese xianxia animation, close-up of a luminous white jade silkworm emerging from a cracked ancient altar, soft blue-white glow illuminating the dark cave, the cultivator reaches out with trembling hands, magical particles floating, 9:16 vertical format, high detail anime style";
        editable.dispatchEvent(new Event("input", { bubbles: true }));
        return { filled: true, method: "contenteditable", length: editable.innerText.length };
      }
    }
    if (!target) return { filled: false, reason: "textarea not found", count: tas.length };
    const nativeInputValueSetter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value").set;
    nativeInputValueSetter.call(target, "Dark fantasy Chinese xianxia animation, close-up of a luminous white jade silkworm emerging from a cracked ancient altar, soft blue-white glow illuminating the dark cave, the cultivator reaches out with trembling hands, magical particles floating, 9:16 vertical format, high detail anime style");
    target.dispatchEvent(new Event("input", { bubbles: true }));
    target.dispatchEvent(new Event("change", { bubbles: true }));
    return { filled: true, length: target.value.length, preview: target.value.slice(0, 50) };
  })()`, sid);
  console.log("[inline] Prompt fill: " + JSON.stringify(r.result.value));
  await sleep(1000);

  // Step 4: Click send button
  console.log("[inline] Step 4: Click send...");
  r = await evaluate(`(() => {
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
  })()`, sid);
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
  
  r = await evaluate(`(() => {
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
  })()`, sid);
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
