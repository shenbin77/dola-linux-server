// Quick check DOLA page for video
const http = require("http");
const WebSocket = require("ws");

async function main() {
  const tabs = await new Promise((resolve, reject) => {
    http.get("http://127.0.0.1:9223/json/list", (res) => {
      let body = "";
      res.on("data", c => body += c);
      res.on("end", () => resolve(JSON.parse(body)));
    }).on("error", reject);
  });

  const tab = tabs.find(t => t.type === "page" && t.url && t.url.includes("dola.com/chat/"));
  if (!tab) { console.log("No tab!"); process.exit(1); }
  console.log("Tab:", tab.title, "|", tab.url);

  const version = await new Promise((resolve, reject) => {
    http.get("http://127.0.0.1:9223/json/version", (res) => {
      let body = "";
      res.on("data", c => body += c);
      res.on("end", () => resolve(JSON.parse(body)));
    }).on("error", reject);
  });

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

  const { sessionId } = await send("Target.attachToTarget", { targetId: tab.id, flatten: true });
  function evaluate(expr) {
    return send("Runtime.evaluate", { expression: expr, returnByValue: true }, sessionId);
  }

  // Get page text
  const textResult = await evaluate("document.body.innerText.slice(-1500)");
  console.log("\n=== PAGE TEXT (last 1500) ===");
  console.log(textResult.result.value);

  // Find ALL video/audio/image elements
  const mediaResult = await evaluate(`JSON.stringify({
    videos: [...document.querySelectorAll("video")].map(v => ({src: v.src||"", currentSrc: v.currentSrc||"", poster: v.poster||"", duration: v.duration||0, readyState: v.readyState})),
    sources: [...document.querySelectorAll("source")].map(s => s.src||""),
    images: [...document.querySelectorAll("img")].map(i => i.src||"").filter(s => s && !s.includes("favicon")).slice(0, 10),
    downloadLinks: [...document.querySelectorAll("a")].filter(a => a.href && /mp4|download|video/i.test(a.href)).map(a => ({text: a.innerText.trim().slice(0,50), href: a.href.slice(0,200)})),
    resources: performance.getEntriesByType("resource").map(e => e.name).filter(n => /mp4|video|download/i.test(n)).slice(0, 10)
  })`);
  console.log("\n=== MEDIA ===");
  console.log(mediaResult.result.value);

  // Screenshot
  const shot = await send("Page.captureScreenshot", { format: "jpeg", quality: 70 }, sessionId);
  require("fs").writeFileSync("/home/ubuntu/dola-server/page_check.jpg", Buffer.from(shot.data, "base64"));
  console.log("\nScreenshot: /home/ubuntu/dola-server/page_check.jpg");

  ws.close();
}

main().catch(e => { console.error(e.message); process.exit(1); });
