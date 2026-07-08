/**
 * ????????????????DOLA ??? DOM ???
 * ?????? Create Video ????????????
 */
const http = require("http");
const WebSocket = require("ws");

const CDP_PORT = 9223;

async function getJson(port, pathname) {
  return new Promise((resolve, reject) => {
    http.get({ host: "127.0.0.1", port, path: pathname, timeout: 5000 }, (res) => {
      let body = "";
      res.on("data", c => body += c);
      res.on("end", () => { try { resolve(JSON.parse(body)); } catch (e) { reject(e); } });
    }).on("error", reject);
  });
}

async function main() {
  const version = await getJson(CDP_PORT, "/json/version");
  const tabs = await getJson(CDP_PORT, "/json/list");
  const tab = tabs.find(t => t.type === "page" && t.url && t.url.includes("dola.com"));
  if (!tab) { console.log("No DOLA tab"); process.exit(1); }

  const ws = new WebSocket(version.webSocketDebuggerUrl);
  await new Promise((r, e) => { ws.addEventListener("open", r, { once: true }); ws.addEventListener("error", e, { once: true }); });

  let id = 1;
  const pending = new Map();
  ws.addEventListener("message", (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message));
      else resolve(msg.result);
    }
  });

  function send(method, params = {}, sessionId) {
    const mid = id++;
    const payload = { id: mid, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      pending.set(mid, { resolve, reject });
      ws.send(JSON.stringify(payload));
    });
  }

  const attached = await send("Target.attachToTarget", { targetId: tab.id, flatten: true });
  const sid = attached.sessionId;
  await send("Runtime.enable", {}, sid);

  // Step 1: Dismiss cookie consent
  console.log("=== Step 1: Dismiss cookie consent ===");
  const dismissResult = await send("Runtime.evaluate", {
    expression: `(() => {
      // Find and click OK button to dismiss cookie consent
      const btns = [...document.querySelectorAll("button")];
      const okBtn = btns.find(b => b.textContent.trim() === "OK");
      if (okBtn) { okBtn.click(); return "clicked OK"; }
      return "no OK button found";
    })()`,
    returnByValue: true,
  }, sid);
  console.log("Dismiss result:", dismissResult.result.value);

  await new Promise(r => setTimeout(r, 1500));

  // Step 2: Click "Create Video"
  console.log("\n=== Step 2: Click Create Video ===");
  const clickResult = await send("Runtime.evaluate", {
    expression: `(() => {
      const btns = [...document.querySelectorAll("button, [role=button], div[class*=button]")];
      const videoBtn = btns.find(b => b.textContent.includes("Create Video") || b.textContent.includes("\u89c6\u9891\u751f\u6210"));
      if (videoBtn) { videoBtn.click(); return "clicked: " + videoBtn.textContent.trim(); }
      return "not found. Buttons: " + btns.map(b => b.textContent.trim().slice(0, 30)).join(" | ");
    })()`,
    returnByValue: true,
  }, sid);
  console.log("Click result:", clickResult.result.value);

  await new Promise(r => setTimeout(r, 2000));

  // Step 3: Dump the composer area DOM
  console.log("\n=== Step 3: Inspect DOM after clicking Create Video ===");
  const domResult = await send("Runtime.evaluate", {
    expression: `(() => {
      const result = {};

      // Find all textareas
      const textareas = [...document.querySelectorAll("textarea")];
      result.textareas = textareas.map(t => ({
        placeholder: t.placeholder,
        value: t.value,
        className: t.className.slice(0, 100),
        disabled: t.disabled,
        rect: t.getBoundingClientRect ? JSON.stringify({x: t.getBoundingClientRect().x, y: t.getBoundingClientRect().y, w: t.getBoundingClientRect().width, h: t.getBoundingClientRect().height}) : null,
      }));

      // Find all contenteditable divs
      const editables = [...document.querySelectorAll('[contenteditable="true"]')];
      result.contentEditables = editables.map(e => ({
        text: e.innerText.slice(0, 100),
        className: e.className.slice(0, 100),
      }));

      // Find all buttons in the bottom/composer area
      const allBtns = [...document.querySelectorAll("button")];
      result.buttons = allBtns.map(b => ({
        text: b.textContent.trim().slice(0, 50),
        disabled: b.disabled,
        className: b.className.slice(0, 80),
      }));

      // Find duration-related elements
      const durationEls = [...document.querySelectorAll("*")].filter(e => {
        const t = e.textContent.trim();
        return (t === "5s" || t === "10s" || t === "Duration" || t.includes("\u65f6\u957f") || t.includes("\u65f6\u95f4")) && e.children.length === 0;
      });
      result.durationElements = durationEls.map(e => ({
        tag: e.tagName,
        text: e.textContent.trim().slice(0, 50),
        className: e.className.slice(0, 80),
      }));

      // Find upload-related elements
      const uploadEls = [...document.querySelectorAll('input[type="file"]')];
      result.fileInputs = uploadEls.length;

      // Find send/submit buttons
      const sendBtns = allBtns.filter(b => {
        const cls = b.className.toLowerCase();
        const txt = b.textContent.trim().toLowerCase();
        return cls.includes("send") || cls.includes("submit") || txt.includes("send") || txt.includes("\u53d1\u9001");
      });
      result.sendButtons = sendBtns.map(b => ({
        text: b.textContent.trim().slice(0, 50),
        disabled: b.disabled,
        className: b.className.slice(0, 100),
        ariaLabel: b.getAttribute("aria-label"),
      }));

      // Dump bottom 300px of the page
      const bottomEls = [...document.querySelectorAll("*")].filter(e => {
        const r = e.getBoundingClientRect();
        return r.y > window.innerHeight - 350 && r.y < window.innerHeight && e.children.length === 0;
      });
      result.bottomElements = bottomEls.slice(0, 30).map(e => ({
        tag: e.tagName,
        text: e.textContent.trim().slice(0, 50),
        className: e.className.slice(0, 80),
        rect: { y: Math.round(e.getBoundingClientRect().y), h: Math.round(e.getBoundingClientRect().height) },
      }));

      return JSON.stringify(result, null, 2);
    })()`,
    returnByValue: true,
  }, sid);
  console.log(domResult.result.value);

  ws.close();
  console.log("\n=== DONE ===");
}

main().catch(e => { console.error("ERROR:", e.message); process.exit(1); });
