// Bonus-track tail: auto-detected, collapsed, skipped by the engine, and re-openable.
const fs = require("fs");
const path = require("path");
const assert = require("assert");
const { JSDOM, VirtualConsole } = require("jsdom");
const root = path.join(__dirname, "..");
const read = (f) => fs.readFileSync(path.join(root, f), "utf8");
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

async function make(tracks, stored) {
  const dom = new JSDOM(read("sidepanel.html").replace(/<script[^>]*><\/script>/g, ""), { runScripts: "outside-only", pretendToBeVisual: true, virtualConsole: new VirtualConsole() });
  const w = dom.window;
  w.IntersectionObserver = class { observe() {} unobserve() {} };
  const cmds = [];
  const store = { "sidebar:cuts": stored };
  w.chrome = {
    runtime: {
      connect: () => ({ onMessage: { addListener() {} }, onDisconnect: { addListener() {} }, postMessage() {} }),
      sendMessage: async (m) => {
        if (m.type === "spotify-status") return { connected: true };
        if (m.type === "spotify-tracks") return { tracks: tracks.map((t) => ({ ...t })) };
        if (m.type === "spotify-album") return { saved: false };
        if (m.type === "spotify-art") return { url: "" };
        return {};
      },
    },
    storage: { local: { get: async (k) => ({ [k]: store[k] }), set: async (o) => Object.assign(store, o) }, onChanged: { addListener() {} } },
  };
  w.eval(read("content.js"));
  w.eval(read("spengine.js"));
  w.__eymReadyWait = 0;
  w.eval(read("spplayer.js"));
  w.eval(read("sidepanel.js"));
  await tick();
  const info = w.__embedYourMusic.classifyAny("https://open.spotify.com/album/49JPEgPvEaFp89xqzeQvF7");
  const card = await w.__eymSpPlayer.build(info, { id: "1", title: "A", artist: "B", artUrl: "", href: "https://rateyourmusic.com/release/album/b/a/", rating: 0, entries: [] }, {});
  w.document.body.append(card);
  return { w, card, store, cmds };
}
const mk = (names, disc = () => 1) => names.map((n, i) => ({ id: `t${i}`, name: n, number: i + 1, disc: disc(i), ms: 1000, saved: false }));

(async () => {
  // a second disc of live songs collapses
  const names = [...Array(8).fill(0).map((_, i) => `Song ${i + 1}`), "When I Hear My Name - Live", "Dead Leaves - Live", "Lovesick - Live"];
  let { card } = await make(mk(names, (i) => (i < 8 ? 1 : 2)));
  let rows = [...card.querySelectorAll(".sp-row")];
  assert.strictEqual(rows.filter((r) => r.hidden).length, 3, "the live disc is collapsed");
  const bar = card.querySelector(".sp-cut");
  assert.ok(/3 extra songs/.test(bar.textContent) && bar.nextElementSibling === rows[8], "divider sits before the extras");
  bar.querySelector(".sp-cut-label").click();
  assert.strictEqual([...card.querySelectorAll(".sp-row")].filter((r) => r.hidden).length, 0, "opens on click");

  // a trailing run of demos on one disc
  ({ card } = await make(mk([...Array(7).fill(0).map((_, i) => `Track ${i + 1}`), "Idea (Demo)", "Idea 2 (Demo)"])));
  assert.strictEqual([...card.querySelectorAll(".sp-row")].filter((r) => r.hidden).length, 2, "trailing demos collapse");

  // a normal album is left alone, with only the faint 'drag up' bar
  ({ card } = await make(mk(Array(10).fill(0).map((_, i) => `Track ${i + 1}`))));
  assert.strictEqual([...card.querySelectorAll(".sp-row")].filter((r) => r.hidden).length, 0);
  assert.ok(card.querySelector(".sp-cut-none"));

  // a saved collapse point wins over detection
  ({ card } = await make(mk(Array(10).fill(0).map((_, i) => `Track ${i + 1}`)), { "spotify:album:49JPEgPvEaFp89xqzeQvF7": 6 }));
  assert.strictEqual([...card.querySelectorAll(".sp-row")].filter((r) => r.hidden).length, 4, "remembered cut applied");

  // the engine never plays past the limit
  const w = new JSDOM("<body></body>", { runScripts: "outside-only", pretendToBeVisual: true }).window;
  w.eval(read("spengine.js"));
  const eng = w.__eymSpEngine.create(w.document.body, () => {});
  eng.handle({ cmd: "load", key: "k", tracks: [1, 2, 3, 4].map((n) => ({ id: `x${n}`, ms: 1000 })), limit: 2 });
  eng.handle({ cmd: "select", i: 1, autoplay: false });
  assert.strictEqual(eng.handle({ cmd: "next" }).idx, 1, "next stops at the collapse point");
  eng.handle({ cmd: "limit", n: 0 });
  assert.strictEqual(eng.handle({ cmd: "next" }).idx, 2, "opening the tail lets it play");
  console.log("bonus tests passed");
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
