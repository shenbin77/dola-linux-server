// ??????- ??? evaluate ???????
var h = require('http');
var WebSocket = require('ws');

h.get({host:'127.0.0.1', port:9223, path:'/json/list'}, function(r) {
  var b = '';
  r.on('data', function(c) { b += c; });
  r.on('end', function() {
    var tabs = JSON.parse(b);
    var dolaTab = tabs.find(function(t) {
      return t.type === 'page' && t.url && t.url.includes('dola.com/chat/') && !t.url.endsWith('chat/');
    }) || tabs.find(function(t) {
      return t.type === 'page' && t.url && t.url.includes('dola.com');
    });
    if (!dolaTab) { console.log('No DOLA tab'); return; }
    console.log('Tab: ' + dolaTab.title);
    
    h.get({host:'127.0.0.1', port:9223, path:'/json/version'}, function(r2) {
      var b2 = '';
      r2.on('data', function(c) { b2 += c; });
      r2.on('end', function() {
        var ver = JSON.parse(b2);
        var ws = new WebSocket(ver.webSocketDebuggerUrl);
        ws.on('open', function() {
          var id = 1;
          
          ws.send(JSON.stringify({
            id: id,
            method: 'Target.attachToTarget',
            params: {targetId: dolaTab.id, flatten: true}
          }));
          
          var sid = null;
          ws.on('message', function(d) {
            var msg = JSON.parse(d);
            if (msg.id === 1 && msg.result) {
              sid = msg.result.sessionId;
              // Enable Runtime
              ws.send(JSON.stringify({
                id: 2,
                method: 'Runtime.enable',
                params: {},
                sessionId: sid
              }));
            }
            if (msg.id === 2) {
              // Get page text
              ws.send(JSON.stringify({
                id: 3,
                method: 'Runtime.evaluate',
                params: {expression: 'document.body.innerText.slice(0, 1500)', returnByValue: true},
                sessionId: sid
              }));
            }
            if (msg.id === 3 && msg.result) {
              console.log('\n=== Page Text ===');
              console.log(msg.result.result.value);
              
              // Check for videos
              ws.send(JSON.stringify({
                id: 4,
                method: 'Runtime.evaluate',
                params: {expression: 'var vs=[...document.querySelectorAll("video")]; var dl=[...document.querySelectorAll("a")].filter(function(a){return a.href&&(a.href.indexOf("mp4")>=0||a.href.indexOf("download")>=0)}); JSON.stringify({videos:vs.map(function(v){return v.src}),links:dl.map(function(a){return a.href})})', returnByValue: true},
                sessionId: sid
              }));
            }
            if (msg.id === 4 && msg.result) {
              console.log('\n=== Media ===');
              try { console.log(JSON.parse(msg.result.result.value)); } catch(e) { console.log(msg.result.result.value); }
              ws.close();
              process.exit(0);
            }
          });
        });
      });
    });
  });
});
