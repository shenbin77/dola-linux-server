// Deep scan DOLA page for video URL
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

  const tab = tabs.find(t => t.type === "page" && t.url && t.url.includes("dola.com/chat/3841562"));
  if (!tab) { console.log("No target tab!"); process.exit(1); }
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

  // 1. Check ALL performance entries for video/mp4 URLs
  const perfResult = await evaluate(`JSON.stringify(
    performance.getEntriesByType("resource")
      .map(e => e.name)
      .filter(n => /mp4|video|download|tos|flow/i.test(n))
      .slice(0, 20)
  )`);
  console.log("\n=== PERF RESOURCES (video/mp4/download) ===");
  console.log(perfResult.result.value);

  // 2. Check ALL elements with video-related attributes
  const elementResult = await evaluate(`JSON.stringify({
    allVideos: [...document.querySelectorAll("video")].map(v => ({
      src: v.src, currentSrc: v.currentSrc, 
      dataSrc: v.getAttribute("data-src"),
      children: [...v.children].map(c => c.tagName + ":" + (c.src||""))
    })),
    allIframes: [...document.querySelectorAll("iframe")].map(i => i.src).filter(s => s),
    // Check for blob URLs
    blobUrls: [...document.querySelectorAll("*")].map(e => {
      const styles = window.getComputedStyle(e);
      const bg = styles.backgroundImage;
      return bg && bg.includes("blob") ? bg : null;
    }).filter(Boolean).slice(0, 5),
    // Check for download buttons or links
    downloadEls: [...document.querySelectorAll("[class*=download], [class*=save], [class*=Download], [data-action*=download]")].map(e => ({
      tag: e.tagName,
      text: e.innerText.trim().slice(0, 50),
      cls: e.className.slice(0, 80),
      href: e.href || "",
      onclick: e.onclick ? "has onclick" : ""
    })).slice(0, 10),
    // Check for video player containers
    playerEls: [...document.querySelectorAll("[class*=player], [class*=video], [class*=Video], [class*=media]")].map(e => ({
      tag: e.tagName,
      cls: e.className.slice(0, 80),
      innerHTML: e.innerHTML.slice(0, 200)
    })).slice(0, 10)
  })`);
  console.log("\n=== ELEMENTS ===");
  console.log(elementResult.result.value);

  // 3. Try clicking the video poster/play button to trigger video load
  console.log("\n=== TRYING CLICK ON VIDEO AREA ===");
  const clickResult = await evaluate(`(() => {
    // Find the video poster image (the 4th image in our list, which is the flow-image-sign one)
    const imgs = [...document.querySelectorAll("img")].filter(i => i.offsetWidth > 0 && /flow-image-sign|tos-mya/.test(i.src));
    if (imgs.length > 0) {
      const img = imgs[0];
      img.click();
      const rect = img.getBoundingClientRect();
      return { clicked: "img", src: img.src.slice(0, 100), x: rect.x, y: rect.y };
    }
    // Try video-player-wrapper
    const wrapper = document.querySelector("[class*=video-player], [class*=player-wrapper], [class*=VideoPlayer]");
    if (wrapper) {
      wrapper.click();
      return { clicked: "wrapper", cls: wrapper.className.slice(0, 80) };
    }
    return { clicked: "none" };
  })()`);
  console.log(JSON.stringify(clickResult.result.value));
  
  await new Promise(r => setTimeout(r, 3000));

  // 4. After click, check for video elements again
  const afterClick = await evaluate(`JSON.stringify({
    videos: [...document.querySelectorAll("video")].map(v => ({
      src: v.src||"", currentSrc: v.currentSrc||"", 
      readyState: v.readyState, duration: v.duration||0,
      children: [...v.children].map(c => c.tagName + ":" + (c.src||""))
    })),
    sources: [...document.querySelectorAll("source")].map(s => s.src||""),
    perfVideo: performance.getEntriesByType("resource").map(e => e.name).filter(n => /mp4|video|download|tos/i.test(n)).slice(0, 10)
  })`);
  console.log("\n=== AFTER CLICK ===");
  console.log(afterClick.result.value);

  // 5. Check network requests via CDP Network domain
  await send("Network.enable", {}, sessionId);
  // Get cached network requests
  const cachedResult = await evaluate(`(() => {
    // Check if there's a download button that appeared
    const btns = [...document.querySelectorAll("button, a")];
    const dlBtn = btns.find(b => {
      const t = (b.innerText || "").trim().toLowerCase();
      const cls = (b.className || "").toLowerCase();
      return t.includes("download") || t.includes("save") || cls.includes("download") || cls.includes("save");
    });
    if (dlBtn) return { found: true, text: dlBtn.innerText.trim(), cls: dlBtn.className.slice(0, 80), href: dlBtn.href||"" };
    return { found: false };
  })()`);
  console.log("\n=== DOWNLOAD BUTTON ===");
  console.log(JSON.stringify(cachedResult.result.value));

  ws.close();
}

main().catch(e => { console.error(e.message); process.exit(1); });
