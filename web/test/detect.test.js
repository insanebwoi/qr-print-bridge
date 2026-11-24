// Page / card auto-find (public/scan.js detectRGBA) on drawn test photos: light tables, tilted pages,
// rounded ID cards with dark photos at the edge, a finger over a corner, clutter, shadows, an empty table.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const sandbox = { window: {}, document: {} };
new Function('window', 'document', fs.readFileSync(path.join(__dirname, '../public/scan.js'), 'utf8'))(sandbox.window, sandbox.document);
const detect = sandbox.window.Scan.detectRGBA;

let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
function inPoly(x, y, P) { let c = false; for (let i = 0, j = P.length - 1; i < P.length; j = i++) { const [xi, yi] = P[i], [xj, yj] = P[j]; if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) c = !c; } return c; }
function rounded(P, r) { // round corners of convex polygon
  const out = []; for (let i = 0; i < 4; i++) { const p = P[i], a = P[(i+3)%4], b = P[(i+1)%4];
    const da = Math.hypot(a[0]-p[0],a[1]-p[1]), db = Math.hypot(b[0]-p[0],b[1]-p[1]);
    const s = [p[0]+(a[0]-p[0])*r/da, p[1]+(a[1]-p[1])*r/da], e = [p[0]+(b[0]-p[0])*r/db, p[1]+(b[1]-p[1])*r/db];
    for (let k = 0; k <= 6; k++) { const t = k/6; out.push([(1-t)*(1-t)*s[0]+2*t*(1-t)*p[0]+t*t*e[0], (1-t)*(1-t)*s[1]+2*t*(1-t)*p[1]+t*t*e[1]]); } }
  return out; }
function scene({ w = 360, h = 270, bg, bgFn, quad, fg, round = 0, inner = [], noise = 6, shadow = 0 }) {
  const d = new Uint8ClampedArray(w*h*4); const poly = round ? rounded(quad, round) : quad;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let c = bgFn ? bgFn(x, y) : bg;
    if (shadow && inPoly(x - shadow, y - shadow, poly)) c = c.map(v => v * 0.75);
    if (inPoly(x+0.5, y+0.5, poly)) { c = fg; for (const [P, col] of inner) if (inPoly(x+0.5, y+0.5, P)) c = col; }
    const n = (rnd() - 0.5) * noise * 2, i = (y*w+x)*4;
    d[i]=c[0]+n; d[i+1]=c[1]+n; d[i+2]=c[2]+n; d[i+3]=255;
  }
  return { d, w, h, quad };
}
const text = (x0, y0, rows) => Array.from({ length: rows }, (_, r) => [[[x0, y0 + r*12], [x0+120, y0 + r*12], [x0+120, y0+r*12+5], [x0, y0+r*12+5]], [30,30,30]]);
const rot = (cx, cy, W, H, deg) => { const a = deg*Math.PI/180; return [[-W/2,-H/2],[W/2,-H/2],[W/2,H/2],[-W/2,H/2]].map(([x,y]) => [cx + x*Math.cos(a) - y*Math.sin(a), cy + x*Math.sin(a) + y*Math.cos(a)]); };
const S = [
  ['white page on dark table', scene({ bg: [70,60,50], quad: [[80,30],[290,40],[285,250],[70,240]], fg: [235,235,230], inner: text(100,60,10) })],
  ['white page on light-grey table', scene({ bg: [200,200,195], quad: [[80,30],[290,40],[285,250],[70,240]], fg: [245,245,242], inner: text(100,60,10), shadow: 3 })],
  ['page tilted 35°', scene({ bg: [90,80,70], quad: rot(180,135,150,180,35), fg: [240,240,235] })],
  ['ID card, dark photo at edge, rounded', scene({ bg: [120,100,80], quad: [[60,60],[300,55],[305,210],[55,215]], fg: [250,240,200], round: 14, inner: [[[[56,80],[130,80],[130,190],[56,190]], [40,35,30]], ...text(150,90,6)] })],
  ['yellow card on beige (colour only)', scene({ bg: [215,200,165], quad: [[70,60],[290,70],[285,205],[65,200]], fg: [235,205,60], round: 10 })],
  ['card on wood texture', scene({ bgFn: (x,y) => { const v = 110 + 35*Math.sin(x*0.25 + Math.sin(y*0.05)*3); return [v, v*0.75, v*0.5]; }, quad: [[90,70],[280,60],[290,190],[85,200]], fg: [235,235,240], round: 10, inner: text(110,90,5) })],
  ['strong perspective', scene({ bg: [60,60,70], quad: [[120,40],[240,45],[320,250],[40,245]], fg: [230,230,225], inner: text(140,80,8) })],
  ['dark card on white sheet', scene({ bg: [240,240,240], quad: [[80,70],[280,65],[285,195],[75,200]], fg: [30,60,140], round: 10, inner: text(110,100,4).map(([p]) => [p, [220,220,220]]) })],
  ['finger over the card edge', scene({ bg: [90,90,100], quad: [[70,60],[290,55],[295,210],[65,215]], fg: [240,235,225], round: 10, inner: text(100,90,5) }), (sc) => { for (let y=150;y<270;y++) for (let x=270;x<330;x++) if (Math.hypot(x-300,y-150)<28 || (y>150 && x>272 && x<328)) { const i=(y*360+x)*4; sc.d[i]=200; sc.d[i+1]=150; sc.d[i+2]=120; } }],
  ['pen + phone beside the page', scene({ bg: [80,70,60], quad: [[60,40],[240,45],[235,240],[55,235]], fg: [240,240,235], inner: text(80,70,10) }), (sc) => { for (let y=20;y<250;y++) for (let x=0;x<360;x++) { const i=(y*360+x)*4; if (x>270&&x<285&&y>30&&y<230) {sc.d[i]=20;sc.d[i+1]=40;sc.d[i+2]=160;} if (x>300&&x<350&&y>100&&y<200){sc.d[i]=sc.d[i+1]=sc.d[i+2]=25;} } }],
  ['page with heavy shadow gradient', scene({ bgFn: (x) => [150-x*0.2,140-x*0.2,130-x*0.2], quad: [[70,40],[290,35],[300,235],[60,240]], fg: [230,230,225], inner: text(100,70,10) }), (sc) => { for (let y=0;y<270;y++) for (let x=0;x<360;x++) { const i=(y*360+x)*4, f = 1 - 0.45*Math.max(0, (x-150)/210); sc.d[i]*=f; sc.d[i+1]*=f; sc.d[i+2]*=f; } }],
  ['empty table (expect nothing)', Object.assign(scene({ bg: [120,110,100], quad: [[0,0],[0,0],[0,0],[0,0]], fg: [0,0,0] }), { empty: true })],
];
for (const row of S) if (row[2]) row[2](row[1]);

const err = (q, t) => Math.max(...t.map((p) => Math.min(...q.map((c) => Math.hypot(c[0] - p[0], c[1] - p[1])))));
for (const [name, sc] of S) {
  test(`auto-find: ${name}`, () => {
    const q = detect(sc.d, sc.w, sc.h);
    if (sc.empty) return assert.equal(q, null);
    assert.ok(q, 'nothing found');
    assert.ok(err(q, sc.quad) < 7, `corners off by ${err(q, sc.quad).toFixed(1)}px`);
  });
}
