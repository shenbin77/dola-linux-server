// ??? DOLA ??????
var h = require('http');
var WebSocket = require('ws');
var fs = require('fs');

h.get({host:'127.0.0.1', port:9223, path:'/json/list'}, function(r) {
  var b = '';
  r.on('data', function(c) { b += c; });
  r.on('end', function() {
    var tabs = JSON.parse(b);
    var dolaTab = tabs.find(function(t) {
      return t.type === 'page' && t.url && t.url.includes('dola.com');
    });
    if (!dolaTab) { console.log('No DOLA tab'); return; }
    console.log('Tab: ' + dolaTab.title + ' - ' + dolaTab.url);
    
    h.get({host:'127.0.0.1', port:9223, path:'/json/version'}, function(r2) {
      var b2 = '';
      r2.on('data', function(c) { b2 += c; });
      r2.on('end', function() {
        var ver = JSON.parse(b2);
        var ws = new WebSocket(ver.webSocketDebuggerUrl);
        ws.on('open', function() {
          ws.send(JSON.stringify({
            id: 1,
            method: 'Target.attachToTarget',
            params: {targetId: dolaTab.id, flatten: true}
          }));
          
          ws.on('message', function(d) {
            var msg = JSON.parse(d);
            if (msg.id === 1 && msg.result) {
              var sid = msg.result.sessionId;
              // Enable Page
              ws.send(JSON.stringify({id: 2, method: 'Page.enable', params: {}, sessionId: sid}));
            }
            if (msg.id === 2) {
              // Take screenshot
              ws.send(JSON.stringify({
                id: 3,
                method: 'Page.captureScreenshot',
                params: {format: 'jpeg', quality: 60},
                sessionId: sid
              }));
            }
            if (msg.id === 3 && msg.result) {
              var data = msg.result.data;
              fs.writeFileSync('/home/ubuntu/dola-server/screenshot.jpg', Buffer.from(data, 'base64'));
              console.log('Screenshot saved! Size: ' + (data.length / 1024).toFixed(1) + 'KB');
              
              // Also get page text to understand the UI state
              ws.send(JSON.stringify({
                id: 4,
                method: 'Runtime.evaluate',
                params: {expression: 'JSON.stringify({buttons: [...document.querySelectorAll("button,[role=button]")].filter(function(b){return b.offsetWidth>0}).map(function(b){return {text:(b.innerText||"").trim().slice(0,40),cls:(b.className||"").slice(0,60),y:Math.round(b.getBoundingClientRect().y),x:Math.round(b.getBoundingClientRect().x),w:b.offsetWidth}}), textareas: [...document.querySelectorAll("textarea")].map(function(t){return{ph:t.placeholder,vis:t.offsetWidth>0,val:(t.value||"").slice(0,50)}}), mode: (function(){var s=document.querySelector("[class*=mode],[class*=active],[class*=selected]");return s?(s.innerText||"").trim().slice(0,30):"none"})()})', returnByValue: true},
                sessionId: sid
              }));
            }
            if (msg.id === 4 && msg.result && msg.result.result) {
              try {
                var info = JSON.parse(msg.result.result.value);
                console.log('\n=== UI Elements ===');
                console.log('Textareas:', JSON.stringify(info.textareas, null, 2));
                console.log('\nButtons:');
                info.buttons.forEach(function(b) {
                  console.log('  [' + b.x + ',' + b.y + '] ' + b.text + ' (w=' + b.w + ', cls=' + b.cls + ')');
                });
                console.log('\nMode:', info.mode);
              } catch(e) { console.log('Parse error:', e.message); }
              ws.close();
              process.exit(0);
            }
          });
        });
      });
    });
  });
});
