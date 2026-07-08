// ????DOLA ??????????????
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
  if (!tab) { console.log("No DOLA tab found"); return; }

  const ws = new WebSocket(version.webSocketDebuggerUrl);
  await new Promise((r, e) => { ws.addEventListener("open", r, {once:true}); ws.addEventListener("error", e, {once:true}); });

  let nextId = 1;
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
    const id = nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify(payload));
    });
  }

  const attached = await send("Target.attachToTarget", { targetId: tab.id, flatten: true });
  const sid = attached.sessionId;
  await send("Runtime.enable", {}, sid);
  await send("Page.enable", {}, sid);

  // Get page content
  const result = await send("Runtime.evaluate", {
    expression: `(() => {
      const bodyText = (document.body.innerText || "").slice(0, 2000);
      const url = location.href;
      const title = document.title;
      const buttons = Array.from(document.querySelectorAll("button,[role=button]"))
        .filter(el => el.offsetWidth || el.offsetHeight)
        .map(el => ({
          text: (el.innerText || "").trim().slice(0, 50),
          disabled: el.disabled || el.getAttribute("aria-disabled") === "true",
          class: String(el.className || "").slice(0, 80),
        }))
        .slice(0, 30);
      const textareas = Array.from(document.querySelectorAll("textarea,[contenteditable=true],[role=textbox]"))
        .filter(el => el.offsetWidth || el.offsetHeight)
        .map(el => ({
          tag: el.tagName.toLowerCase(),
          text: (el.innerText || el.value || "").slice(0, 100),
          placeholder: el.getAttribute("placeholder") || "",
        }));
      const inputs = Array.from(document.querySelectorAll("input[type=file]"))
        .map(el => ({ accept: el.accept, multiple: el.multiple }));
      return { url, title, bodyText, buttons, textareas, inputs };
    })()`,
    returnByValue: true,
    awaitPromise: true,
  }, sid);

  console.log(JSON.stringify(result.result.value, null, 2));
  ws.close();
}

main().catch(e => console.error(e.message));
