/**
 * ??????????????DOLA cookies
 * ??dola_cookies_clean.json ??? cookies????? CDP ?????Chrome
 *
 * ??????: cd /home/ubuntu/dola-server && node import_dola_cookies.js
 */
const http = require("http");
const fs = require("fs");
const WebSocket = require("ws");

const CDP_PORT = 9223;
const COOKIES_FILE = "./dola_cookies_clean.json";

async function getJson(port, pathname) {
  return new Promise((resolve, reject) => {
    http.get({ host: "127.0.0.1", port, path: pathname, timeout: 5000 }, (res) => {
      let body = "";
      res.on("data", (c) => body += c);
      res.on("end", () => { try { resolve(JSON.parse(body)); } catch (e) { reject(e); } });
    }).on("error", reject);
  });
}

async function main() {
  // Read cookies
  const cookies = JSON.parse(fs.readFileSync(COOKIES_FILE, "utf8"));
  console.log("[1] Loaded", cookies.length, "cookies from", COOKIES_FILE);

  // Connect to Chrome
  const version = await getJson(CDP_PORT, "/json/version");
  const tabs = await getJson(CDP_PORT, "/json/list");
  const dolaTab = tabs.find(t => t.type === "page" && t.url && t.url.includes("dola.com"));
  if (!dolaTab) { console.error("No DOLA tab found"); process.exit(1); }

  console.log("[2] DOLA tab:", dolaTab.url);
  const ws = new WebSocket(version.webSocketDebuggerUrl);
  await new Promise((r, e) => { ws.addEventListener("open", r, { once: true }); ws.addEventListener("error", e, { once: true }); });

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

  // Attach to DOLA page
  const attached = await send("Target.attachToTarget", { targetId: dolaTab.id, flatten: true });
  const sid = attached.sessionId;
  await send("Network.enable", {}, sid);

  // Set each cookie
  console.log("[3] Setting", cookies.length, "cookies...");
  let success = 0;
  let failed = 0;
  for (const cookie of cookies) {
    try {
      // Network.setCookie requires specific format
      const params = {
        name: cookie.name,
        value: cookie.value,
        domain: cookie.domain,
        path: cookie.path || "/",
        secure: cookie.secure,
        httpOnly: cookie.httpOnly,
      };
      if (cookie.expires && cookie.expires > 0) {
        params.expires = cookie.expires;
      }
      if (cookie.sameSite && cookie.sameSite !== "None") {
        params.sameSite = cookie.sameSite;
      }
      const result = await send("Network.setCookie", params, sid);
      if (result.success) {
        success++;
      } else {
        console.log("  FAILED:", cookie.name, cookie.domain);
        failed++;
      }
    } catch (e) {
      console.log("  ERROR setting", cookie.name, ":", e.message);
      failed++;
    }
  }
  console.log("[3] Success:", success, "Failed:", failed);

  // Reload the page to apply cookies
  console.log("[4] Reloading DOLA page...");
  await send("Page.enable", {}, sid);
  await send("Page.reload", { ignoreCache: true }, sid);

  // Wait for page to load
  await new Promise(r => setTimeout(r, 5000));

  // Check login state
  const pageState = await send("Runtime.evaluate", {
    expression: `(() => ({
      url: location.href,
      title: document.title,
      bodyText: (document.body.innerText || "").slice(0, 800),
      hasLogin: document.body.innerText.includes("Log In"),
    }))()`,
    returnByValue: true,
  }, sid);
  console.log("[5] Page state after cookie import:");
  console.log("  URL:", pageState.result.value.url);
  console.log("  Title:", pageState.result.value.title);
  console.log("  Has Login button:", pageState.result.value.hasLogin);
  console.log("  Body preview:", pageState.result.value.bodyText.slice(0, 300));

  ws.close();
  console.log("\n=== DONE ===");
}

main().catch(e => { console.error("ERROR:", e.message); process.exit(1); });
