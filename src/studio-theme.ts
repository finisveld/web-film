export const studioHtml = `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Web Film</title><link rel="icon" href="data:,">
<style>
:root{color-scheme:dark;--accent:#ffb518;--rule:#35353c}
*{box-sizing:border-box}
body{margin:0;background:#101115;color:#fafafa;font:15px system-ui;display:grid;height:100dvh;grid-template-rows:auto 1fr auto}
header,footer{display:flex;gap:16px;align-items:center;padding:14px 3vw}
header{border-bottom:1px solid var(--rule)}
strong{display:flex;align-items:center;gap:10px;white-space:nowrap;font-size:18px}
svg{color:var(--accent)}
#name{border-left:1px solid #74747a;padding-left:16px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
select,button{padding:7px 10px;border-radius:4px;background:#191a1e;border:1px solid #67676e;color:inherit;font:inherit;cursor:pointer}
select{margin-left:auto;max-width:42vw}
button:hover,select:hover{border-color:var(--accent)}
main{display:grid;position:relative;min-height:0;place-items:center;margin:2vh 3vw 0;overflow:hidden}
#stage{overflow:hidden;position:relative;background:#08080b}
iframe,canvas{transform-origin:top left;position:absolute;inset:0;border:0;pointer-events:none}
footer{flex-wrap:wrap;padding-bottom:24px;justify-content:center}
input{accent-color:var(--accent);width:100%;cursor:pointer}
output,small{font:14px ui-monospace,Consolas,monospace}
output{margin-right:auto}
small{margin-left:auto;color:#bfbfc5}
#status{position:absolute;max-width:95%;background:#15151a;padding:10px}
#status:empty{display:none}
@media(max-width:640px){#name,small{display:none}footer{gap:8px}header{justify-content:space-between}}
</style><header><strong><svg viewBox="0 0 30 24" width="26" height="22" fill="none" stroke="currentColor" stroke-width="2">
<path d="M1 1H29V23H1ZM7 1V23M23 1V23M1 6H7M1 12H7M1 18H7M23 6H29M23 12H29M23 18H29"/></svg>Web Film</strong>
<span id="name"></span><select id="shot" aria-label="Shot"></select></header>
<main><div id="stage"></div><span id="status" role="status">Loading…</span></main>
<footer><input type="range" id="scrub" min="0" value="0" aria-label="Frame">
<output id="clock"></output><button id="prev" aria-label="Previous frame">◀|</button>
<button id="play">Play</button><button id="next" aria-label="Next frame">|▶</button><small id="size"></small></footer>
<script type="module" src="ui.js"></script></html>`
