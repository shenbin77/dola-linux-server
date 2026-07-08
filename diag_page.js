// DOLA Chrome ????????? (??? sessionId)
var h = require('http');
var WebSocket = require('ws');

h.get({host:'127.0.0.1', port:9223, path:'/json/list'}, function(r) {
  var b = '';
  r.on('data', function(c) { b += c; });
  r.on('end', function() {
    var tabs = JSON.parse(b);
    var dolaTab = tabs.find(function(t) {
      return t.type === 'page' && t.url && t.url.includes('dola.com');
    });
    if (!dolaTab) { console.log('No DOLA tab'); return; }
    console.log('Tab URL: ' + dolaTab.url);
    
    h.get({host:'127.0.0.1', port:9223, path:'/json/version'}, function(r2) {
      var b2 = '';
      r2.on('data', function(c) { b2 += c; });
      r2.on('end', function() {
        var ver = JSON.parse(b2);
        var ws = new WebSocket(ver.webSocketDebuggerUrl);
        ws.on('open', function() {
          var id = 1;
          function send(method, params, sid, cb) {
            var myId = id++;
            var msg = {id: myId, method: method, params: params || {}};
            if (sid) msg.sessionId = sid;
            ws.send(JSON.stringify(msg));
            var handler = function(d) {
              var resp = JSON.parse(d);
              if (resp.id === myId) {
                ws.removeListener('message', handler);
                cb(resp);
              }
            };
            ws.on('message', handler);
          }
          
          send('Target.attachToTarget', {targetId: dolaTab.id, flatten: true}, null, function(resp) {
            var sid = resp.result.sessionId;
            console.log('Session ID: ' + sid);
            
            send('Runtime.enable', {}, sid, function() {
              var expr = "JSON.stringify({" +
                "textareas: [...document.querySelectorAll('textarea')].map(function(t) {" +
                "  return {placeholder: t.placeholder, cls: (t.className||'').slice(0,80), vis: t.offsetWidth > 0, val: (t.value||'').slice(0,50)}" +
                "}).filter(function(t){return t.vis})," +
                "inputs: [...document.querySelectorAll('input[type=text]')].map(function(t) {" +
                "  return {placeholder: t.placeholder, cls: (t.className||'').slice(0,80), vis: t.offsetWidth > 0}" +
                "}).filter(function(t){return t.vis})," +
                "editDivs: [...document.querySelectorAll('div[contenteditable=true]')].map(function(t) {" +
                "  return {cls: (t.className||'').slice(0,80), vis: t.offsetWidth > 0, txt: (t.innerText||'').slice(0,50)}" +
                "}).filter(function(t){return t.vis})," +
                "btns: [...document.querySelectorAll('button,[role=button]')].filter(function(b) {" +
                "  return b.offsetWidth > 0 && b.getBoundingClientRect().y > window.innerHeight - 250" +
                "}).map(function(b) {" +
                "  return {text: (b.innerText||'').trim().slice(0,30), cls: (b.className||'').slice(0,50), y: Math.round(b.getBoundingClientRect().y), x: Math.round(b.getBoundingClientRect().x)}" +
                "})," +
                "totalTA: [...document.querySelectorAll('textarea')].length," +
                "url: window.location.href" +
                "})";
              
              send('Runtime.evaluate', {expression: expr, returnByValue: true}, sid, function(resp2) {
                if (resp2.result && resp2.result.value) {
                  var info = JSON.parse(resp2.result.value);
                  console.log('\n=== Visible Textareas ===');
                  console.log(JSON.stringify(info.textareas, null, 2));
                  console.log('\n=== Visible Text Inputs ===');
                  console.log(JSON.stringify(info.inputs, null, 2));
                  console.log('\n=== Visible Editable Divs ===');
                  console.log(JSON.stringify(info.editDivs, null, 2));
                  console.log('\n=== Bottom Buttons ===');
                  console.log(JSON.stringify(info.btns, null, 2));
                  console.log('\nTotal textareas:', info.totalTA);
                  console.log('URL:', info.url);
                } else if (resp2.exceptionDetails) {
                  console.log('Exception:', JSON.stringify(resp2.exceptionDetails));
                } else {
                  console.log('Response:', JSON.stringify(resp2).slice(0, 500));
                }
                ws.close();
              });
            });
          });
        });
      });
    });
  });
});
