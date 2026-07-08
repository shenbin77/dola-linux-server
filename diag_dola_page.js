const http = require("http");
const WebSocket = require("ws");

async function main() {
  // Get tabs
  const tabs = await new Promise((resolve, reject) => {
    http.get("http://127.0.0.1:9223/json/list", (res) => {
      let body = "";
      res.on("data", c => body += c);
      res.on("end", () => resolve(JSON.parse(body)));
    }).on("error", reject);
  });

  // Find DOLA chat tab (not the main /chat/ page)
  const dolaTab = tabs.find(t => t.type === "page" && t.url && t.url.includes("dola.com/chat/"));
  if (!dolaTab) {
    console.log("NO DOLA CHAT TAB FOUND");
    console.log("Available tabs:", tabs.map(t => t.type + " | " + t.url).join("\n"));
    process.exit(1);
  }
  console.log("Tab:", dolaTab.title, "|", dolaTab.url);

  // Connect to the tab
  const ws = new WebSocket(dolaTab.webSocketDebuggerUrl);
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

  function send(method, params = {}) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }

  function evaluate(expr) {
    return send("Runtime.evaluate", { expression: expr, returnByValue: true });
  }

  // 1. Get page text
  const textResult = await evaluate("document.body.innerText.slice(0, 3000)");
  console.log("\n=== PAGE TEXT (first 3000 chars) ===");
  console.log(textResult.result.value);

  // 2. Check for video elements
  const videoResult = await evaluate(`JSON.stringify({
    videos: [...document.querySelectorAll("video")].map(v => ({src: v.src || "", currentSrc: v.currentSrc || "", poster: v.poster || ""})),
    videoLinks: [...document.querySelectorAll("a")].filter(a => a.href && (a.href.includes("mp4") || a.href.includes("download") || a.href.includes("video"))).map(a => ({text: a.innerText.trim().slice(0,80), href: a.href.slice(0,150)})),
    mediaSrcs: [...document.querySelectorAll("img, video, source")].map(e => e.src || e.currentSrc || "").filter(s => s && (s.includes("video") || s.includes("mp4") || s.includes("download")))
  })`);
  console.log("\n=== VIDEO/MEDIA ELEMENTS ===");
  console.log(videoResult.result.value);

  // 3. Check for status messages
  const statusResult = await evaluate(`JSON.stringify({
    quotaBlock: /??????\\s*0|??????|???????????????|points left today/.test(document.body.innerText),
    portraitBlock: /??????|?????????|likeness/.test(document.body.innerText),
    contentReject: /??????|??????|cannot generate/.test(document.body.innerText),
    videoReady: /??????|video is ready|Your video/.test(document.body.innerText),
    generating: /?????generating|???|queue|pending/.test(document.body.innerText),
    bodyLen: document.body.innerText.length
  })`);
  console.log("\n=== STATUS CHECK ===");
  console.log(statusResult.result.value);

  // 4. Get all buttons text
  const btnResult = await evaluate(`JSON.stringify([...document.querySelectorAll("button")].filter(b => b.offsetWidth > 0).map(b => b.innerText.trim()).filter(t => t).slice(0, 20))`);
  console.log("\n=== VISIBLE BUTTONS ===");
  console.log(btnResult.result.value);

  // 5. Take screenshot
  const screenshotResult = await send("Page.captureScreenshot", { format: "jpeg", quality: 70 });
  require("fs").writeFileSync("/home/ubuntu/dola-server/diag_screenshot.jpg", Buffer.from(screenshotResult.data, "base64"));
  console.log("\n=== SCREENSHOT SAVED ===");
  console.log("/home/ubuntu/dola-server/diag_screenshot.jpg");

  ws.close();
}

main().catch(e => { console.error("ERROR:", e.message); process.exit(1); });
