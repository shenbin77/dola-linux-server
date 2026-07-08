// ??? More ????????????
const http = require("http");
const WebSocket = require("ws");

async function getJson(port, path) {
  return new Promise((resolve, reject) => {
    http.get({ host: "127.0.0.1", port, path, timeout: 5000 }, (res) => {
      let body = "";
      res.on("data", c => body += c);
      res.on("end", () => { try { resolve(JSON.parse(body)); } catch(e) { reject(e); } });
    }).on("error", reject);
  });
}

async function main() {
  const version = await getJson(9223, "/json/version");
  const tabs = await getJson(9223, "/json/list");
  const tab = tabs.find(t => t.type === "page" && t.url && t.url.includes("dola.com"));
  const ws = new WebSocket(version.webSocketDebuggerUrl);
  await new Promise((r, e) => { ws.addEventListener("open", r, {once:true}); ws.addEventListener("error", e, {once:true}); });
  let nextId = 1;
  const pending = new Map();
  ws.addEventListener("message", (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id && pending.has(msg.id)) { const {resolve,reject}=pending.get(msg.id); pending.delete(msg.id); msg.error?reject(new Error(msg.error.message)):resolve(msg.result); }
  });
  function send(method, params = {}, sessionId) { const id=nextId++; const p={id,method,params}; if(sessionId)p.sessionId=sessionId; return new Promise((r,e)=>{pending.set(id,{resolve:r,reject:e});ws.send(JSON.stringify(p));}); }

  const attached = await send("Target.attachToTarget", { targetId: tab.id, flatten: true });
  const sid = attached.sessionId;
  await send("Runtime.enable", {}, sid);

  // Click "More" button
  const clickResult = await send("Runtime.evaluate", {
    expression: `(() => {
      const btns = Array.from(document.querySelectorAll("button,[role=button]"))
        .filter(el => el.offsetWidth || el.offsetHeight)
        .filter(el => (el.innerText || "").trim() === "More");
      if (btns.length === 0) return { clicked: false, reason: "More button not found" };
      btns[0].click();
      return { clicked: true };
    })()`,
    returnByValue: true,
  }, sid);
  console.log("Click More:", JSON.stringify(clickResult.result.value));

  // Wait and inspect what appeared
  await new Promise(r => setTimeout(r, 1000));
  const inspect = await send("Runtime.evaluate", {
    expression: `(() => {
      const allText = [];
      document.querySelectorAll("button,[role=button],a,div,span").forEach(el => {
        if (el.offsetWidth || el.offsetHeight) {
          const text = (el.innerText || "").trim();
          if (text && text.length < 50 && text.length > 0) allText.push(text);
        }
      });
      return [...new Set(allText)].slice(0, 50);
    })()`,
    returnByValue: true,
  }, sid);
  console.log("Visible texts after More:", JSON.stringify(inspect.result.value, null, 2));

  ws.close();
}

main().catch(e => console.error(e.message));
