// Check DOLA account quotas - no Chinese chars in source to avoid encoding issues
const http = require("http");
const WebSocket = require("ws");
const fs = require("fs");

const CDP_PORT = 9223;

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

async function main() {
  const accounts = JSON.parse(fs.readFileSync("/home/ubuntu/dola-server/accounts.json", "utf8"));
  const dolaAccounts = accounts.accounts.filter(a => a.provider === "dola");
  
  console.log("=== DOLA ACCOUNT QUOTA CHECK (July 3, 2026) ===\n");
  for (const a of dolaAccounts) {
    const mu = a.manualUsage || {};
    const dates = Object.keys(mu).sort();
    console.log(a.worker + " | email=" + a.email);
    for (const d of dates) {
      console.log("  " + d + ": " + JSON.stringify(mu[d]));
    }
    if (dates.length === 0) console.log("  No manual usage records");
    console.log("");
  }

  // Now check the actual DOLA page for real-time quota
  console.log("=== CHECKING DOLA PAGE FOR LIVE QUOTA ===");
  const tabs = await getJson(CDP_PORT, "/json/list");
  const dolaTab = tabs.find(t => t.type === "page" && t.url && t.url.includes("dola.com"));
  if (!dolaTab) { console.log("No DOLA tab!"); process.exit(1); }
  
  console.log("Tab:", dolaTab.url);
  const version = await getJson(CDP_PORT, "/json/version");
  const ws = new WebSocket(version.webSocketDebuggerUrl);
  await new Promise((r, e) => { ws.on("open", r); ws.on("error", e); });
  
  let nextId = 1;
  const pending = new Map();
  ws.on("message", (data) => {
    const msg = JSON.parse(data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message));
      else resolve(msg.result);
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

  const { sessionId } = await send("Target.attachToTarget", { targetId: dolaTab.id, flatten: true });
  function evaluate(expr) {
    return send("Runtime.evaluate", { expression: expr, returnByValue: true }, sessionId);
  }

  // Get page text and search for quota keywords using unicode escapes
  // \u4eca\u65e5\u5269\u4f59 = "today remaining"
  // \u70b9 = "points"  
  // \u989d\u5ea6 = "quota"
  // \u751f\u6210\u6b21\u6570 = "generation count"
  const textResult = await evaluate("document.body.innerText");
  const pageText = textResult.result.value;
  
  // Search for quota indicators
  const quotaPatterns = [
    { name: "today_remaining", regex: /\u4eca\u65e5\u5269\u4f59[:\s]*(\d+)/g },
    { name: "points_left", regex: /(\d+)\s*points?\s*left/gi },
    { name: "remaining", regex: /\u5269\u4f59\s*(\d+)/g },
    { name: "quota_block", regex: /\u989d\u5ea6\u4e0d\u8db3|\u751f\u6210\u6b21\u6570\u5df2\u7ecf\u8fbe\u5230\u4e0a\u9650/g },
    { name: "generation_count", regex: /\u751f\u6210\u6b21\u6570/g }
  ];
  
  for (const p of quotaPatterns) {
    const matches = [...pageText.matchAll(p.regex)];
    if (matches.length > 0) {
      console.log(p.name + ": " + matches.map(m => m[0]).join(", "));
    }
  }
  
  // Get all lines with relevant keywords
  const lines = pageText.split("\n");
  const relevantLines = lines.filter(l => {
    return /\u5269\u4f59|points|\u989d\u5ea6|\u6b21\u6570|credit|quota|today|\u4eca\u65e5/i.test(l);
  });
  console.log("\nRelevant lines:", relevantLines.length > 0 ? relevantLines : "NONE");
  
  // Check buttons and UI
  const uiResult = await evaluate(`JSON.stringify({
    buttons: [...document.querySelectorAll("button")].filter(b => b.offsetWidth > 0).map(b => b.innerText.trim()).filter(t => t).slice(0, 30),
    createVideoBtns: [...document.querySelectorAll("button")].filter(b => /video|Video|\u89c6\u9891|Create/i.test(b.innerText)).map(b => ({text: b.innerText.trim(), disabled: b.disabled})),
    durationBtns: [...document.querySelectorAll("button")].filter(b => /5s|10s|5\u79d2|10\u79d2/i.test(b.innerText)).map(b => ({text: b.innerText.trim(), disabled: b.disabled, selected: b.className.includes("active") || b.className.includes("selected")})),
    sendBtn: [...document.querySelectorAll("button")].filter(b => b.offsetWidth > 0 && b.offsetHeight > 0).filter(b => { const r = b.getBoundingClientRect(); return r.y > window.innerHeight - 150 && r.x > window.innerWidth - 200; }).map(b => ({text: b.innerText.trim(), disabled: b.disabled, cls: b.className.slice(0,80)}))
  })`);
  console.log("\n=== UI STATE ===");
  console.log(uiResult.result.value);

  ws.close();
  console.log("\nDone.");
}

main().catch(e => { console.error("ERROR:", e.message); process.exit(1); });
