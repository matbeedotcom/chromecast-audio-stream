'use strict';
// Served to phones, laptops, a Raspberry Pi... anything with a browser becomes a speaker.
module.exports = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Audio Cast</title><style>
:root{color-scheme:light dark}body{margin:0;min-height:100vh;display:grid;place-content:center;justify-items:center;gap:16px;
font:16px/1.5 system-ui,sans-serif;text-align:center;padding:24px}button{font:inherit;font-weight:600;padding:14px 28px;
border:0;border-radius:999px;background:#1a5fd0;color:#fff}p{margin:0;max-width:32ch}
</style></head><body><h1>Use this device as a speaker</h1><button id="b">Start listening</button>
<p id="s" role="status">Plays whatever the PC is playing.</p><script>
var id='web-'+Math.random().toString(36).slice(2,8),a=null,b=document.getElementById('b'),s=document.getElementById('s');
function stop(t){if(a){a.onerror=a.onended=a.onplaying=null;a.pause();a.removeAttribute('src');a.load();a=null}b.textContent='Start listening';s.textContent=t}
b.onclick=function(){if(a)return stop('Stopped.');a=new Audio('stream/'+id+'.wav');b.textContent='Stop';s.textContent='Connecting...';
a.onplaying=function(){s.textContent='Playing.'};a.onerror=a.onended=function(){stop('The stream ended. Start again to reconnect.')};
a.play().catch(function(){stop('Could not start playback.')})};
</script></body></html>`;
