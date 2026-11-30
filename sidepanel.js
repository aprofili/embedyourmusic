// Side panel player: what you started playing on rateyourmusic.com (RYM link, service tabs,
// player, your star rating, a Like-current-song button for Spotify) plus lists of other albums to
// play: Similar, Recommended, Challenge, Favorites and History. Pages send the release through
// background.js while this panel is open; with it closed, pages embed players in the page.
// content.js is loaded first for its embed helpers (it finds nothing to do on this page).
(() => {
  const api = globalThis.browser ?? globalThis.chrome;
  const eym = globalThis.__embedYourMusic;
  const { classifyAny, makeFrame, resolveBandcamp, trackList, ORDER, LABELS } = eym;
  const PLAYED_KEY = "sidebar:played";
  const LAST_KEY = "sidebar:last";
  const PLAYED_MAX = 100;
  const FAVS_KEY = "sidebar:favs35";
  const FAVS_TTL = 24 * 3600 * 1000;
  const ROW = 44; // px, see .item in sidepanel.css
  const PLACEHOLDER_ART = /blank|spacer|placeholder|transparent|pixel|1x1|\.gif(\?|$)/i; // lazy-load stand-ins, never a cover

  const $ = (id) => document.getElementById(id);
  const selfWrites = {}; // key -> time this panel last wrote it (so its own writes don't trigger a refresh)
  const store = {
    get: (k) => api.storage.local.get(k).then((o) => (o && o[k]) || null).catch(() => null),
    set: (k, v) => {
      selfWrites[k] = Date.now();
      return api.storage.local.set({ [k]: v }).catch(() => {});
    },
  };
  let current = null; // { payload, tabId, counted }
  let played = []; // newest first, no duplicates
  let token = 0;
  // Your ratings (0-10) seen anywhere: { "p:<release path>": r, "i:<release id>": r } (content.js and this panel write
  // it). Rated albums are greyed out in Recommended / Challenge / Similar / More by artist / New music and skipped by the dice.
  let ratings = {};
  const pathKey = (href) => {
    try {
      return `p:${new URL(href, "https://rateyourmusic.com").pathname}`;
    } catch {
      return "";
    }
  };
  const ratingOf = (item) => Math.max(ratings[pathKey(item.href)] || 0, (item.id && ratings[`i:${item.id}`]) || 0);
  const isRated = (item) => !!item.rated || ratingOf(item) > 0;
  // Grey out (or un-grey) rows already on screen.
  function dimRows() {
    for (const row of document.querySelectorAll(".acc .item[data-href]")) {
      const kind = row.closest(".acc").dataset.kind;
      if (kind === "history" || kind === "favorites") continue;
      row.classList.toggle("rated", isRated({ href: row.dataset.href, id: row.dataset.id, rated: row.dataset.rated === "1" }));
    }
    if (typeof refreshPlaylists === "function") refreshPlaylists();
  }

  // ---- Connection to the background worker ----
  // Connected while open: this is how pages know to play here. The worker can be stopped and
  // restarted by the browser (which drops this port), so reconnect and ping to keep it alive.
  let port;
  let taskStatus = { text: "", t: 0 }; // what the background says it is waiting on
  function connect() {
    port = api.runtime.connect({ name: "sidepanel" });
    port.onMessage.addListener((msg) => {
      if (msg.type === "play") render({ ...msg.payload, tabId: msg.tabId });
      else if (msg.type === "rating" && current && current.payload.id === msg.id) setRating(msg.rating);
      else if (msg.type === "task-status") taskStatus = { text: msg.text, t: Date.now() };
      else if (msg.type === "backup-restored") setTimeout(() => location.reload(), 300); // data came back from your account
      else if (msg.type === "history") {
        toast(msg.text, !msg.ok);
        if (msg.ok) refreshOpenList("history");
      }
    });
    port.onDisconnect.addListener(() => setTimeout(connect, 200));
  }
  connect();
  setInterval(() => {
    try {
      port.postMessage({ type: "ping" });
    } catch {
      /* reconnects via onDisconnect */
    }
  }, 20000);

  // ---- Rating ----
  let rating = 0;
  let hover = 0;

  // Built once and updated in place: rebuilding on hover would remove the element under the
  // pointer, so its mouseleave would never fire and the hover value would stick.
  const starEls = [];
  function buildStars() {
    const box = $("rating");
    for (let i = 1; i <= 5; i++) {
      const star = document.createElement("span");
      star.textContent = "★";
      for (const [side, value] of [["l", i * 2 - 1], ["r", i * 2]]) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = side;
        b.title = `${value / 2} stars`;
        b.addEventListener("mouseenter", () => {
          hover = value;
          drawStars();
        });
        b.addEventListener("click", () => rate(value));
        star.append(b);
      }
      starEls.push(star);
      box.append(star);
    }
    const clear = () => {
      hover = 0;
      drawStars();
    };
    box.addEventListener("mouseleave", clear);
    document.documentElement.addEventListener("mouseleave", clear);
    window.addEventListener("blur", clear);
  }

  function drawStars() {
    const shown = hover || rating;
    starEls.forEach((star, idx) => {
      const i = idx + 1;
      star.className = "star " + (shown >= i * 2 ? "full" : shown === i * 2 - 1 ? "half" : "");
    });
  }
  buildStars();

  function noteRating(href, value, known, id) {
    if (!href || !known) return;
    const k = pathKey(href);
    if (ratings[k] === value && (!id || ratings[`i:${id}`] === value)) return;
    ratings[k] = value;
    if (id) ratings[`i:${id}`] = value;
    store.set("sidebar:ratings", ratings);
    dimRows();
  }

  // ---- Reviews: "Add Review" once an album is rated, "Read Review" once it has one ----
  // sidebar:reviews = { "<release path>": { reviewed, url, t } }, written by content.js when a release page is seen,
  // and here when a review is sent. An album rated here for the first time opens the box straight away.
  let reviews = {};
  const reviewKey = () => {
    try {
      return current && current.payload.href ? new URL(current.payload.href, "https://rateyourmusic.com").pathname : "";
    } catch {
      return "";
    }
  };
  const reviewBox = $("review-box");
  const reviewBtn = $("review-btn");
  const reviewDrafts = new Map();
  const checking = new Set();
  function closeReview() {
    const k = reviewKey();
    if (k && !reviewBox.hidden) reviewDrafts.set(k, $("review-text").value);
    reviewBox.hidden = true;
  }
  function openReview(focus = true) {
    const k = reviewKey();
    if (!k) return;
    $("review-text").value = reviewDrafts.get(k) || "";
    $("review-status").textContent = "";
    reviewBox.hidden = false;
    if (focus) {
      $("review-text").focus();
      if (reviewBox.scrollIntoView) reviewBox.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }
    paintReview();
  }
  function paintReview() {
    const k = reviewKey();
    const rec = k && reviews[k];
    reviewBtn.hidden = true;
    if (!current || !k) return closeReview();
    if (rec && rec.reviewed) {
      reviewBtn.textContent = "Read Review";
      reviewBtn.title = "Open your review on RYM";
      reviewBtn.hidden = false;
      reviewBox.hidden = true;
      return;
    }
    if (!rating) {
      reviewBox.hidden = true;
      return; // not rated, not reviewed: nothing to offer
    }
    if (!rec) {
      checkReview(); // rated, review status unknown: find out (the button appears once it is)
      return;
    }
    reviewBtn.textContent = reviewBox.hidden ? "Add Review" : "Hide review box";
    reviewBtn.title = "Write a review on RYM";
    reviewBtn.hidden = false;
    if (Date.now() - (rec.t || 0) > 6 * 3600e3) checkReview(true);
  }
  async function checkReview(quiet) {
    const who = current;
    const k = reviewKey();
    if (!who || !k || !who.payload.href || checking.has(k)) return;
    checking.add(k);
    let res;
    try {
      res = await api.runtime.sendMessage({ type: "to-rym", tabId: who.tabId, msg: { type: "check-review", href: who.payload.href } });
    } catch {
      res = null;
    }
    checking.delete(k);
    const rec = res && typeof res.reviewed === "boolean" ? { reviewed: res.reviewed, url: res.url || "", t: Date.now() } : reviews[k] || { reviewed: false, url: "", t: Date.now() - 5 * 3600e3 }; // unreadable: offer "Add Review" anyway
    reviews[k] = rec;
    if (res && typeof res.reviewed === "boolean") store.get("sidebar:reviews").then((all) => store.set("sidebar:reviews", { ...(all || {}), [k]: rec }));
    if (current === who) paintReview();
  }
  reviewBtn.addEventListener("click", () => {
    const rec = reviews[reviewKey()];
    if (rec && rec.reviewed) {
      window.open(rec.url || `${new URL(current.payload.href, "https://rateyourmusic.com").href}#my_review`, "_blank", "noopener");
    } else if (reviewBox.hidden) openReview();
    else {
      closeReview();
      paintReview();
    }
  });
  $("review-cancel").addEventListener("click", () => {
    closeReview();
    paintReview();
  });
  $("review-send").addEventListener("click", async () => {
    const who = current;
    const k = reviewKey();
    const text = $("review-text").value.trim();
    const status = $("review-status");
    if (!who || !k || !text) {
      status.textContent = "Write something first.";
      return;
    }
    const send = $("review-send");
    send.disabled = true;
    status.textContent = "Saving…";
    if (!who.payload.id) await ensureId(who);
    let res;
    try {
      res = await api.runtime.sendMessage({ type: "to-rym", tabId: who.tabId, msg: { type: "save-review", href: who.payload.href, id: who.payload.id || "", text, publish: $("review-pub").checked } });
    } catch {
      res = null;
    }
    send.disabled = false;
    if (res && res.ok) {
      const rec = { reviewed: true, url: res.url || "", t: Date.now() };
      reviews[k] = rec;
      reviewDrafts.delete(k);
      store.get("sidebar:reviews").then((all) => store.set("sidebar:reviews", { ...(all || {}), [k]: rec }));
      $("review-text").value = "";
      if (current === who) {
        reviewBox.hidden = true;
        paintReview();
      }
      toast("Review saved on RYM");
    } else status.textContent = `Couldn't save (${(res && res.error) || "no response"}).`;
  });

  function setRating(value, known = true) {
    rating = value;
    hover = 0;
    if (current) {
      current.payload.rating = value;
      if (known) current.payload.ratingKnown = true;
      store.set(LAST_KEY, current.payload);
      noteRating(current.payload.href, value, known, current.payload.id);
    }
    const note = $("rating-note");
    note.textContent = "";
    if (!known) {
      // Rating never read for this album: offer one request to find out (stars still work).
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "more";
      btn.textContent = "Check rating";
      btn.title = "Fetch your current rating from RYM (one request)";
      btn.addEventListener("click", checkRating);
      note.append(btn);
    } else note.textContent = value ? `Your rating: ${value / 2}` : "Not rated";
    drawStars();
    if (typeof paintReview === "function" && reviewBtn) paintReview();
  }

  async function rememberIdLocal(href, id) {
    try {
      const ids = (await store.get("sidebar:ids")) || {};
      ids[new URL(href).pathname] = id;
      await store.set("sidebar:ids", ids);
    } catch {}
  }

  // The album's RYM id (rating, Similar and play history need it): known, remembered, or read from its page.
  async function ensureId(who) {
    const p = who.payload;
    if (p.id || !p.href) return p.id || "";
    try {
      const ids = await store.get("sidebar:ids");
      p.id = (ids && ids[new URL(p.href).pathname]) || "";
    } catch {}
    if (p.id) return p.id;
    const r = await api.runtime.sendMessage({ type: "to-rym", tabId: who.tabId, msg: { type: "check-rating", id: "", href: p.href, title: p.title, artist: p.artist } }).catch(() => null);
    if (r && r.id) {
      p.id = r.id;
      rememberIdLocal(p.href, r.id);
      if (r.ratingKnown && current === who) setRating(r.rating, true);
    }
    return p.id || "";
  }

  async function checkRating() {
    if (!current) return;
    const who = current;
    $("rating-note").textContent = "Checking…";
    let res;
    try {
      res = await api.runtime.sendMessage({ type: "to-rym", tabId: who.tabId, msg: { type: "check-rating", id: who.payload.id || "", href: who.payload.href, title: who.payload.title, artist: who.payload.artist } });
    } catch {
      res = null;
    }
    if (current !== who) return;
    if (res && res.id && !who.payload.id) {
      who.payload.id = res.id;
      rememberIdLocal(who.payload.href, res.id);
    }
    if (res && res.ratingKnown) setRating(res.rating, true);
    else {
      setRating(rating, false);
      $("rating-note").append(` (${(res && res.error) || "couldn't read it"})`);
    }
  }

  async function rate(value) {
    if (!current) return;
    if (!current.payload.id) {
      $("rating-note").textContent = "Finding album…";
      if (!(await ensureId(current))) {
        $("rating-note").textContent = "Couldn't find this album's RYM id.";
        return;
      }
    }
    $("rating-note").textContent = "Saving…";
    let res;
    try {
      res = await Promise.race([
        api.runtime.sendMessage({ type: "rate", tabId: current.tabId, id: current.payload.id, rating: value, href: current.payload.href }),
        new Promise((r) => setTimeout(() => r({ error: "RYM didn't answer in time, try again" }), 50000)),
      ]);
    } catch {
      res = null;
    }
    if (res && res.ok) {
      const first = !rating && value > 0;
      setRating(value); // confirmed by the page's own widget a moment later
      if (first && !(reviews[reviewKey()] || {}).reviewed) openReview(true); // first rating: offer the review box right away
    } else {
      $("rating-note").textContent = `Couldn't rate (${(res && res.error) || "no response"}).`;
    }
  }

  // ---- "Help me decide" (the ? next to the stars) ----
  // Up to 10 questions: is this album better or worse than one you've rated? The first compares it with the middle of
  // your ratings, each answer halves the range that still fits, the last few double-check its edges with other albums.
  // Then the best-fitting rating is filled in (sent to RYM like a star click) and the review box opens.
  // Albums come from sidebar:ratedlib (your collection pages, read slowly by the background) plus ratings seen anywhere.
  const quizBox = $("rate-quiz");
  let quiz = null;
  function closeQuiz() {
    quiz = null;
    quizBox.hidden = true;
    quizBox.textContent = "";
  }
  const titleCase = (s) => s.replace(/-/g, " ").replace(/(^|\s)(\p{Ll})/gu, (_m, a, b) => a + b.toUpperCase());
  const quizEl = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  };
  const starsText = (r) => `${"★".repeat(Math.floor(r / 2))}${r % 2 ? "½" : ""} (${r / 2})`;
  async function quizPool(skipPath) {
    const lib = (await store.get("sidebar:ratedlib")) || {};
    const pool = new Map(); // level -> [{ path, title, artist, named }]
    const add = (path, r, title, artist, named) => {
      if (!(r >= 1 && r <= 10) || path === skipPath) return;
      if (!pool.has(r)) pool.set(r, []);
      pool.get(r).push({ path, title, artist, named });
    };
    for (const [path, v] of Object.entries(lib)) if (Array.isArray(v)) add(path, v[0], v[1], v[2], true);
    for (const [k, r] of Object.entries(ratings)) {
      if (!k.startsWith("p:") || lib[k.slice(2)]) continue;
      const m = /^\/release\/[^/]+\/([^/]+)\/([^/]+)\/?$/.exec(k.slice(2));
      if (m) add(k.slice(2), r, titleCase(decodeURIComponent(m[2])), titleCase(decodeURIComponent(m[1])), false);
    }
    return pool;
  }
  async function startQuiz() {
    if (!current) return;
    if (quiz) return closeQuiz();
    const who = current;
    let skip = "";
    try {
      skip = new URL(who.payload.href).pathname;
    } catch {}
    quizBox.hidden = false;
    quizBox.textContent = "Getting your ratings…";
    const st = (await api.runtime.sendMessage({ type: "ratings-sync" }).catch(() => null)) || {};
    const pool = await quizPool(skip);
    if (current !== who) return;
    const total = [...pool.values()].reduce((n, l) => n + l.length, 0);
    if (total < 5 || pool.size < 3) {
      quizBox.textContent = "";
      quizBox.append(quizEl("div", "", st.running || st.next ? `Reading your ratings from your RYM collection${st.pages ? ` (page ${Math.max(1, (st.next || 1) - 1)} of ${st.pages})` : ""}, slowly so RYM doesn't mind. Try again in a minute.` : `Not enough rated albums to compare with yet${st.error ? ` (${st.error})` : ""}.`));
      const row = quizEl("div", "rq-btns");
      const again = quizEl("button", "more", "Try again");
      again.type = "button";
      again.onclick = () => {
        closeQuiz();
        startQuiz();
      };
      const cancel = quizEl("button", "more", "Close");
      cancel.type = "button";
      cancel.onclick = closeQuiz;
      row.append(again, cancel);
      quizBox.append(row);
      return;
    }
    quiz = { who, pool, ans: [], used: new Set(), log: [] };
    askNext();
  }
  function askNext() {
    const q = quiz;
    if (!q || current !== q.who) return closeQuiz();
    const H = globalThis.__eymRateHelp;
    const left = (l) => (q.pool.get(l) || []).filter((x) => !q.used.has(x.path));
    if (H.done(q.ans)) return finishQuiz();
    const level = H.nextLevel(q.ans, (l) => left(l).length > 0);
    if (!level) return finishQuiz();
    const cands = left(level);
    const named = cands.filter((x) => x.named);
    const item = (named.length ? named : cands)[Math.floor(Math.random() * (named.length || cands.length))];
    q.used.add(item.path);
    quizBox.textContent = "";
    quizBox.hidden = false;
    quizBox.append(quizEl("div", "rq-head", `Is ${q.who.payload.title || "this album"} better or worse than…`));
    const card = quizEl("a", "rq-album");
    card.href = `https://rateyourmusic.com${item.path}`;
    card.target = "_blank";
    card.rel = "noopener";
    const img = quizEl("img", "rq-art");
    img.hidden = true;
    img.referrerPolicy = "no-referrer";
    img.onload = () => (img.hidden = false);
    const text = quizEl("div", "rq-text");
    text.append(quizEl("div", "rq-title", item.title), quizEl("div", "rq-artist", item.artist));
    card.append(img, text);
    quizBox.append(card);
    api.runtime
      .sendMessage({ type: "cover-art", item: { title: item.title, artist: item.artist, href: `https://rateyourmusic.com${item.path}` } })
      .then((r) => r && r.url && quiz === q && (img.src = r.url))
      .catch(() => {});
    const row = quizEl("div", "rq-btns");
    const answer = (label, cmp, cls = "more") => {
      const b = quizEl("button", cls, label);
      b.type = "button";
      b.onclick = () => {
        if (quiz !== q) return;
        if (cmp !== null) {
          q.ans.push({ r: level, cmp });
          q.log.push({ item, r: level, cmp });
        }
        askNext();
      };
      return b;
    };
    row.append(answer("Better", 1, "more rq-yes"), answer("About the same", 0), answer("Worse", -1, "more rq-yes"), answer("Don't know it", null, "more rq-skip"));
    quizBox.append(row);
    const foot = quizEl("div", "rq-foot", `Question ${q.ans.length + 1} of up to ${H.MAX_Q}`);
    const stop = quizEl("button", "rq-link", q.ans.length ? "Decide now" : "Cancel");
    stop.type = "button";
    stop.onclick = () => (q.ans.length ? finishQuiz() : closeQuiz());
    foot.append(stop);
    quizBox.append(foot);
  }
  async function finishQuiz() {
    const q = quiz;
    if (!q) return;
    quiz = null;
    if (!q.ans.length) return closeQuiz();
    const x = globalThis.__eymRateHelp.estimate(q.ans);
    quizBox.textContent = "";
    quizBox.append(quizEl("div", "rq-head", `Your answers point to ${starsText(x)}`));
    const list = quizEl("div", "rq-log");
    for (const e of q.log) list.append(quizEl("div", "", `${e.cmp > 0 ? "better than" : e.cmp < 0 ? "worse than" : "about the same as"} ${e.item.title} (${starsText(e.r)})`));
    quizBox.append(list);
    const close = quizEl("button", "rq-link", "Close");
    close.type = "button";
    close.onclick = closeQuiz;
    quizBox.append(close);
    if (current !== q.who) return;
    await rate(x); // fills the stars in and saves it on RYM, like a star click
    if (current === q.who && reviewBox.hidden && !(reviews[reviewKey()] || {}).reviewed) openReview(true);
  }
  $("rate-help").addEventListener("click", startQuiz);

  // Stay blank until the first view is built, then fade in (no flash of the unloaded state).
  // ---- Keeping your place while a new album loads ----
  // The player area keeps its height while it is swapped, then eases to the new height; the row you clicked stays
  // where it was on screen (the scroll position follows the layout) until you scroll yourself.
  let anchor = null;
  let anchorOff = null;
  function holdPlace(row) {
    if (anchorOff) anchorOff();
    anchor = null;
    anchorOff = null;
    const now = $("now");
    if (now.hidden === false && now.offsetHeight) now.style.minHeight = `${now.offsetHeight}px`;
    if (!row || typeof ResizeObserver === "undefined") return;
    const scroller = document.scrollingElement || document.documentElement;
    const a = { row, top: row.getBoundingClientRect().top };
    anchor = a;
    const fix = () => {
      if (anchor !== a || !row.isConnected) return;
      const d = row.getBoundingClientRect().top - a.top;
      if (Math.abs(d) >= 1) scroller.scrollTop += d;
    };
    const ro = new ResizeObserver(fix);
    ro.observe(now);
    ro.observe(document.body);
    const stop = () => {
      ro.disconnect();
      clearTimeout(timer);
      for (const ev of ["wheel", "touchstart", "keydown", "pointerdown"]) window.removeEventListener(ev, stop, true);
      if (anchor === a) anchor = null;
      anchorOff = null;
    };
    const timer = setTimeout(stop, 6000);
    for (const ev of ["wheel", "touchstart", "keydown", "pointerdown"]) window.addEventListener(ev, stop, true);
    anchorOff = stop;
  }
  // The new player is in: let the area ease from the held height to the new one.
  function settlePlace() {
    const now = $("now");
    if (!now.style.minHeight) return;
    const from = now.offsetHeight;
    now.style.minHeight = "";
    const to = now.offsetHeight;
    if (Math.abs(from - to) < 2 || !now.animate) return;
    now.style.overflow = "hidden";
    const an = now.animate([{ height: `${from}px` }, { height: `${to}px` }], { duration: 350, easing: "ease" });
    an.onfinish = an.oncancel = () => (now.style.overflow = "");
  }

  // While an album loads the player area shows only "Loading…" (no tabs, stars or half-built card).
  const loading = (on) => {
    const now = $("now");
    now.classList.toggle("loading", on);
    clearTimeout(loading.t);
    if (on) loading.t = setTimeout(() => now.classList.remove("loading"), 60000); // never stay hidden
  };
  const reveal = () => {
    loading(false);
    document.body.classList.add("ready");
    settlePlace();
  };
  setTimeout(reveal, 3500); // never stay blank

  // The rating box moves into the custom player (under the art); anything that clears the body puts it back first.
  const rateBox = $("rate-box");
  const rateHome = rateBox.parentNode;
  const restoreRate = () => {
    if (rateBox.parentNode !== rateHome) rateHome.append(rateBox);
    if (quizBox.parentNode !== rateHome) rateHome.append(quizBox);
    if (reviewBox.parentNode !== rateHome) rateHome.append(reviewBox);
  };
  {
    const bodyEl = $("body");
    const desc = Object.getOwnPropertyDescriptor(Node.prototype, "textContent");
    Object.defineProperty(bodyEl, "textContent", {
      configurable: true,
      get() {
        return desc.get.call(this);
      },
      set(v) {
        restoreRate();
        desc.set.call(this, v);
      },
    });
  }

  // ---- Where you were: one song number and one timestamp for the album last played (sidebar:resume) ----
  // Playing a different album starts it from the top, and that is what gets stored.
  let repeatOn = false; // the repeat toggle (off unless you turn it on; remembered)
  const repeatReady = store.get("sidebar:repeat").then((r) => (repeatOn = !!r));
  let resume = null; // { key, idx, pos(ms) }
  let resumeSaved = 0;
  const resumeReady = store.get("sidebar:resume").then((r) => {
    if (!resume) resume = r;
  });
  const resumeFor = (key) => {
    if (resume && resume.key === key) return resume;
    resume = { key, idx: 0, pos: 0 };
    store.set("sidebar:resume", resume);
    return null; // a different album: from the start
  };
  function saveResume(key, s) {
    if (!resume || resume.key !== key) resume = { key, idx: 0, pos: 0 };
    const pos = Math.max(0, Math.round(s.pos || 0));
    const moved = s.idx !== resume.idx || Math.abs(pos - resume.pos) >= 3000 || (s.paused && pos !== resume.pos);
    if (!moved || Date.now() - resumeSaved < 1500 && s.idx === resume.idx) return;
    resume = { key, idx: s.idx, pos };
    resumeSaved = Date.now();
    store.set("sidebar:resume", resume);
  }

  // Album title and artist as links to their RYM pages (the artist page is read off the release's address).
  function titleLinks(payload) {
    const box = document.createElement("div");
    box.className = "plain-head";
    const mk = (cls, text, href) => {
      const a = document.createElement(href ? "a" : "div");
      a.className = cls;
      a.textContent = text;
      if (href) Object.assign(a, { href, target: "_blank", rel: "noopener" });
      return a;
    };
    let artistHref = "";
    try {
      const m = /^\/release\/[^/]+\/([^/]+)\//.exec(new URL(payload.href, "https://rateyourmusic.com").pathname);
      if (m) artistHref = `https://rateyourmusic.com/artist/${m[1]}`;
    } catch {}
    box.append(mk("sp-title", payload.title || "Untitled", payload.href), mk("sp-artist", payload.artist || "", artistHref));
    return box;
  }

  // ---- Player ----
  function render(payload, restore) {
    const my = ++token;
    closeReview(); // (keeps what was typed for that album)
    current = { payload, tabId: payload.tabId == null ? null : payload.tabId, counted: false };
    closeQuiz();
    $("empty").hidden = true;
    $("now").hidden = false;
    setRating(payload.rating || 0, payload.ratingKnown !== false);
    store.set(LAST_KEY, payload);
    noteRating(payload.href, payload.rating, payload.ratingKnown !== false, payload.id);

    const tabs = $("tabs");
    const body = $("body");
    if (!anchorOff) holdPlace(null);
    loading(true);
    tabs.textContent = "";
    body.textContent = "";
    body.className = "";

    const entries = [];
    for (const service of ORDER) {
      const e = (payload.entries || []).find((x) => x.service === service);
      const info = e && classifyAny(e.href);
      if (info && info.service === service) entries.push({ service, href: e.href, info });
    }

    if (!entries.length) {
      if (globalThis.__eymSpPlayer) globalThis.__eymSpPlayer.resetTint();
      // Nothing to embed: still show what this is.
      const box = document.createElement("div");
      box.className = "fallback";
      if (payload.artUrl) {
        const img = document.createElement("img");
        img.referrerPolicy = "no-referrer";
        img.src = payload.artUrl;
        box.append(img);
      }
      const text = document.createElement("div");
      const note = document.createElement("div");
      note.className = "hint";
      note.textContent = "No streaming links found for this release.";
      text.append(titleLinks(payload), note);
      box.append(text);
      body.append(box);
      reveal();
    } else {
      const slots = new Map();
      const buttons = new Map();
      let active = null;

      const load = (entry, slot) => {
        const { info, service } = entry;
        const plain = () => {
          if (globalThis.__eymSpPlayer) globalThis.__eymSpPlayer.resetTint();
          if (info.maxWidth) slot.style.maxWidth = `${info.maxWidth}px`;
          const frame = makeFrame(info.src, info.height, `${LABELS[service]} player`);
          slot.append(titleLinks(payload), frame);
          if (service === "spotify") {
            // Best effort: once the embed reports it is paused, press play for the user.
            const kick = (e) => {
              if (e.origin !== "https://open.spotify.com" || e.source !== frame.contentWindow) return;
              const d = e.data && typeof e.data === "object" ? e.data : {};
              const q = d.payload || d.data || d;
              if (typeof q.isPaused !== "boolean") return;
              window.removeEventListener("message", kick);
              if (q.isPaused) frame.contentWindow.postMessage({ command: "toggle" }, "*");
            };
            window.addEventListener("message", kick);
          }
          const list = service === "spotify" && trackList(info, frame, { compact: true, onListened: () => markListening(payload) });
          if (list) slot.append(list);
        };
        if (service === "spotify" && globalThis.__eymSpPlayer) {
          // Our own player (hidden embed + track list) when Spotify is connected; else the plain embed.
          slot.textContent = "Loading…";
          Promise.all([resumeReady, repeatReady])
            .then(() => globalThis.__eymSpPlayer.build(info, payload, { autoplay: !restore, resume: resumeFor(info.key), repeat: repeatOn, onRepeat: (on) => { repeatOn = on; store.set("sidebar:repeat", on); }, onProgress: (s) => saveResume(info.key, s), onArt: (u) => noteArt(payload.href, u), onPlay: () => {
              if (current && current.payload === payload && !current.counted) {
                current.counted = true;
                addPlayed(payload);
              }
            } }))
            .then((node) => {
              if (my !== token) return;
              slot.textContent = "";
              if (node) {
                slot.append(node);
                node.rateSlot.append(rateBox);
                const bar = node.querySelector(".sp-barrow");
                if (bar) node.insertBefore(reviewBox, bar); // the review box opens inside the card, under the title and stars
                if (bar) node.insertBefore(quizBox, reviewBox);
              } else plain();
              reveal();
            })
            .catch(() => {
              if (my !== token) return;
              slot.textContent = "";
              plain();
              reveal();
            });
          return;
        }
        if (info.kind !== "bandcamp") {
          plain();
          reveal();
          return;
        }
        slot.textContent = "Loading…";
        resolveBandcamp(info.url).then((res) => {
          if (my !== token) return;
          slot.textContent = "";
          if (res) slot.append(titleLinks(payload), makeFrame(res.src, res.height, "Bandcamp player"));
          else slot.append("Couldn't load the Bandcamp player.");
          reveal();
        });
      };

      const select = (entry) => {
        if (active === entry) return;
        active = entry;
        for (const [e, b] of buttons) {
          b.classList.toggle("rym-tab-active", e === entry);
          b.setAttribute("aria-pressed", String(e === entry));
        }
        for (const s of slots.values()) s.hidden = true;
        let slot = slots.get(entry);
        if (!slot) {
          slot = document.createElement("div");
          slot.className = "rym-embed-slot";
          slots.set(entry, slot);
          body.append(slot);
          load(entry, slot);
        }
        slot.hidden = false;
      };

      for (const entry of entries) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "rym-reco-tab";
        b.textContent = LABELS[entry.service];
        b.setAttribute("aria-pressed", "false");
        b.addEventListener("click", () => select(entry));
        buttons.set(entry, b);
        tabs.append(b);
      }
      select(entries.find((e) => e.service === payload.service) || entries.find((e) => e.service === "spotify") || entries[0]);
    }

    refreshOpenList("similar");
    setArtistHead(payload.artist);
    refreshOpenList("artist");
  }

  // After really listening (see watchPlayback), set the album as "currently listening" on RYM, once a day.
  // Small status note at the bottom of the panel (play history sent, a list being re-read, ...).
  let toastTimer;
  function toast(text, bad) {
    let t = document.getElementById("eym-toast");
    if (!t) {
      t = document.createElement("div");
      t.id = "eym-toast";
      document.body.append(t);
    }
    t.textContent = text;
    t.classList.toggle("bad", !!bad);
    t.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove("show"), bad ? 6000 : 3000);
  }

  // Play history is sent by the background (it also works with the panel closed); it reports back for the toast.
  function markListening(payload) {
    api.runtime.sendMessage({ type: "listened", state: { rymId: payload.id || "", href: payload.href || "", title: payload.title || "", artist: payload.artist || "" } }).catch(() => {});
  }

  // ---- History: only releases whose player you actually interacted with ----
  // Clicking play inside the (cross-origin) player moves focus into its iframe, which blurs this window.
  window.addEventListener("blur", () => {
    setTimeout(() => {
      const el = document.activeElement;
      if (current && !current.counted && el && el.tagName === "IFRAME" && $("body").contains(el)) {
        current.counted = true;
        addPlayed(current.payload);
      }
    }, 0);
  });

  function addPlayed(payload) {
    const entry = {
      id: payload.id,
      title: payload.title,
      artist: payload.artist,
      artUrl: payload.artUrl || (played.find((p) => p.href === payload.href) || {}).artUrl || "",
      href: payload.href,
      at: Date.now(),
    };
    played = [entry, ...played.filter((p) => p.href !== entry.href)].slice(0, PLAYED_MAX);
    store.set(PLAYED_KEY, played);
    refreshOpenList("history");
  }

  // ---- Lists ----
  // Album URL -> a cover URL that loaded here (a fallback, or Spotify's). Fills covers that were missing before.
  let artOk = {};
  let artTimer;
  store.get("sidebar:art-ok").then((v) => (artOk = { ...(v || {}), ...artOk }));
  function noteArt(href, url) {
    if (!href || artOk[href] === url) return;
    artOk[href] = url;
    const p = played.find((x) => x.href === href);
    if (p && !p.artUrl) p.artUrl = url;
    clearTimeout(artTimer);
    artTimer = setTimeout(() => {
      const keys = Object.keys(artOk);
      if (keys.length > 1500) for (const k of keys.slice(0, keys.length - 1500)) delete artOk[k];
      store.set("sidebar:art-ok", artOk);
      store.set(PLAYED_KEY, played);
    }, 1000);
  }
  const shuffle = (arr) => {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  };

  const isVideo = (i) => {
    try {
      return /^\/release\/(video|musicvideo|music-video|concert|film|dvd)\//.test(new URL(i.href).pathname);
    } catch {
      return false;
    }
  };

  // A list scraped badly (titles missing, e.g. only "▶") is not shown; it is re-read from RYM instead.
  const goodTitle = (i) => i && /[\p{L}\p{N}]/u.test(i.title || "");
  const healthy = (items) => !!(items && items.length && items.filter(goodTitle).length >= items.length * 0.8);

  // ---- The dice: each section's die gets a random face (1-6) the first time it is drawn, and keeps it ----
  const faces = {};
  const PIPS = { 1: [[12, 12]], 2: [[8.5, 8.5], [15.5, 15.5]], 3: [[8.5, 8.5], [12, 12], [15.5, 15.5]], 4: [[8.5, 8.5], [15.5, 8.5], [8.5, 15.5], [15.5, 15.5]], 5: [[8.5, 8.5], [15.5, 8.5], [12, 12], [8.5, 15.5], [15.5, 15.5]], 6: [[8.5, 8], [15.5, 8], [8.5, 12], [15.5, 12], [8.5, 16], [15.5, 16]] };
  function dieFace(kind) {
    const n = faces[kind] || (faces[kind] = 1 + Math.floor(Math.random() * 6));
    const dots = PIPS[n].map(([x, y]) => `<circle cx="${x}" cy="${y}" r="1.6"/>`).join("");
    return `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true"><rect x="3.5" y="3.5" width="17" height="17" rx="4"/><g fill="currentColor" stroke="none">${dots}</g></svg>`;
  }

  // The RYM page a section comes from (null when there isn't one yet).
  async function pageUrl(kind) {
    const base = "https://rateyourmusic.com";
    const user = await store.get("sidebar:user");
    const href = current && current.payload && current.payload.href;
    switch (kind) {
      case "recommended":
      case "challenge":
        return user ? `${base}/recommendations/${user}/release/` : `${base}/recommendations/`;
      case "newmusic":
      case "toplistening":
        return `${base}/new-music/`;
      case "charts":
        return `${base}${chartSel}`;
      case "history":
        return user ? `${base}/play-history/${user}/` : null;
      case "favorites":
        return user ? `${base}/collection/${user}/r3.5-5.0/` : null;
      case "playlists":
        return user ? `${base}/list/${user}/` : `${base}/lists/`;
      case "similar":
        return href || null;
      case "artist": {
        const m = href && /^\/release\/[^/]+\/([^/]+)\//.exec(new URL(href).pathname);
        return m ? `${base}/artist/${m[1]}` : null;
      }
    }
    return null;
  }

  // ---- Top albums: which chart ----
  const CHART_BASE = "/charts/top/album/";
  const chartPeriods = () => {
    const y = new Date().getFullYear();
    return [
      [String(y), `${CHART_BASE}${y}/`],
      ["All time", `${CHART_BASE}all-time/`],
      ...[1, 2, 3].map((i) => [String(y - i), `${CHART_BASE}${y - i}/`]),
      ...["2020s", "2010s", "2000s", "1990s", "1980s", "1970s"].map((d) => [d, `${CHART_BASE}${d}/`]),
    ];
  };
  let chartSel = chartPeriods()[0][1];
  let chartExtra = []; // charts you filtered or saved on the website: [{ path, label }]
  const chartSelReady = Promise.all([store.get("sidebar:chartsel"), store.get("sidebar:charts-seen"), store.get("sidebar:charts-saved")]).then(([s, seen, saved]) => {
    chartExtra = [...(saved || []), ...(seen || [])].filter((x, i, a) => x && x.path && a.findIndex((y) => y.path === x.path) === i);
    if (s && typeof s === "string" && s.startsWith(CHART_BASE)) chartSel = s;
  });
  const chartLabel = (path) => {
    const hit = chartPeriods().find((x) => x[1] === path) || chartExtra.find((x) => x.path === path);
    return hit ? (hit.label || `${hit[0]} albums`) : "top albums";
  };
  function chartPicker(acc) {
    const sel = document.createElement("select");
    sel.className = "chart-pick";
    sel.title = "Which chart";
    sel.setAttribute("aria-label", "Which chart");
    const group = (label, opts) => {
      const g = document.createElement("optgroup");
      g.label = label;
      for (const [text, value] of opts) {
        const o = document.createElement("option");
        o.textContent = text;
        o.value = value;
        g.append(o);
      }
      return g;
    };
    sel.append(group("Top albums of…", chartPeriods()));
    const extra = chartExtra.map((x) => [x.label, x.path]);
    if (extra.length) sel.append(group("Your filtered & saved charts", extra));
    sel.value = chartSel;
    if (sel.value !== chartSel) {
      // a chart not in the list any more: keep it selectable
      sel.append(group("Current", [[chartLabel(chartSel), chartSel]]));
      sel.value = chartSel;
    }
    sel.addEventListener("change", () => {
      chartSel = sel.value;
      store.set("sidebar:chartsel", chartSel);
      openList(acc);
    });
    return sel;
  }
  async function chartMore() {
    const all = (await store.get("sidebar:charts")) || {};
    const path = chartSel;
    const rec = all[path];
    if (!rec || (rec.loaded || 1) >= (rec.pages || 1)) return;
    const next = (rec.loaded || 1) + 1;
    toast(`Reading page ${next} of ${chartLabel(path)}…`);
    const res = await api.runtime.sendMessage({ type: "to-rym", tabId: current && current.tabId, msg: { type: "fetch-chart", path: `${path}${next}/` } }).catch(() => null);
    if (!(res && res.items && res.items.length)) return toast(`Couldn't read page ${next} (${(res && res.error) || "no response"})`, true);
    const have = new Set(rec.items.map((i) => i.href));
    rec.items = [...rec.items, ...res.items.filter((i) => !have.has(i.href))];
    rec.loaded = next;
    await store.set("sidebar:charts", { ...all, [path]: rec });
    if (path === chartSel) refreshOpenList("charts");
  }

  // A list from a RYM page, minus videos and anything Spotify doesn't have (answers cached a week by the background);
  // the filtered list is kept until the raw one changes.
  async function spotifyOnly(kind, none) {
    const d = await listData(kind);
    if (!d.items) return failed(d);
    const key = LISTS[kind].key;
    const raw = await store.get(key);
    const done = await store.get(`${key}-f`);
    if (done && raw && done.src === raw.t && healthy(done.items)) return { items: done.items };
    const f = (await api.runtime.sendMessage({ type: "sp-filter", items: d.items }).catch(() => null)) || { items: d.items, filtered: false };
    const items = f.items.filter((i) => !isVideo(i));
    if (f.filtered && raw) store.set(`${key}-f`, { t: Date.now(), src: raw.t, items });
    return items.length ? { items } : { message: none };
  }

  // ---- List data: one loader for every list read from a RYM page ----
  // Visiting the page saves the list too. Missing or broken: read it now (the background uses a RYM tab you have open
  // on that page, else a helper tab it closes again). Older than its ttl: show it and refresh behind the scenes.
  const H = 3600e3;
  const LISTS = {
    recommended: { key: "sidebar:lists", ttl: 12 * H, msg: { type: "read-reco" }, label: "your recommendations page", page: "https://rateyourmusic.com/recommendations/", get: (v) => v && v.recommended },
    challenge: { key: "sidebar:lists", ttl: 12 * H, msg: { type: "read-reco" }, label: "your recommendations page", page: "https://rateyourmusic.com/recommendations/", get: (v) => v && v.challenge },
    newmusic: { key: "sidebar:newmusic", ttl: 6 * H, msg: { type: "fetch-newmusic" }, label: "RYM's new-music page", page: "https://rateyourmusic.com/new-music/", get: (v) => v },
    // What RYM users are playing right now: changes through the day, so it is re-read twice a day.
    toplistening: { key: "sidebar:toplistening", ttl: 12 * H, msg: { type: "fetch-toplistening" }, label: "RYM's Top listening (new-music page)", page: "https://rateyourmusic.com/new-music/", get: (v) => v },
    history: { key: "sidebar:rymhist", ttl: 0.5 * H, msg: { type: "fetch-history" }, label: "your RYM play history", page: "https://rateyourmusic.com/", get: (v) => v },
  };
  const toStore = (kind, res) => {
    const t = Date.now();
    if (LISTS[kind].key === "sidebar:lists") return { recommended: { t, items: res.recommended || [] }, challenge: { t, items: res.challenge || [] } };
    return { t, items: res.items || [] };
  };
  const sameKey = (kind) => Object.keys(LISTS).filter((k) => LISTS[k].key === LISTS[kind].key);
  const refreshing = new Map();
  function refreshList(kind) {
    const L = LISTS[kind];
    if (refreshing.has(L.key)) return refreshing.get(L.key);
    const job = api.runtime
      .sendMessage({ type: "to-rym", tabId: current && current.tabId, msg: L.msg })
      .catch(() => null)
      .then(async (res) => {
        if (!res || res.error) return { error: (res && res.error) || "no response" };
        const next = toStore(kind, res);
        const got = L.get(next);
        // Never replace a good list with an empty or broken read (an empty play history is fine).
        if (!(got && (healthy(got.items) || (kind === "history" && Array.isArray(res.items))))) return { error: "the page had no albums on it" };
        await store.set(L.key, next);
        return { ok: true };
      })
      .finally(() => refreshing.delete(L.key));
    refreshing.set(L.key, job);
    return job;
  }
  async function listData(kind) {
    const L = LISTS[kind];
    let v = L.get(await store.get(L.key));
    if (v && healthy(v.items)) {
      if (Date.now() - (v.t || 0) > L.ttl) refreshList(kind).then((r) => r.ok && sameKey(kind).forEach(refreshOpenList));
      return { items: v.items.filter(goodTitle) };
    }
    if (kind !== "history") toast(v && v.items && v.items.length ? `That list looked broken; re-reading ${L.label}…` : `Reading ${L.label}…`);
    const r = await refreshList(kind);
    v = L.get(await store.get(L.key));
    if (v && healthy(v.items)) return { items: v.items.filter(goodTitle) };
    if (r.ok && kind === "history") return { items: [] }; // nothing played yet is a fine answer
    return { error: r.error || "the list came out empty or broken", label: L.label, page: L.page };
  }
  const failed = (d) => ({ message: `Couldn't read ${d.label} (${d.error}).`, retry: true, page: d.page });

  const setArtistHead = (name) => {
    const h = document.querySelector('.acc[data-kind="artist"] .acc-head');
    if (h) h.textContent = name ? `More by ${name}` : "More by this artist";
  };

  // -> { items } or { message }
  const SOURCES = {
    async similar() {
      if (!current) return { message: "Play an album to see similar albums." };
      await ensureId(current);
      if (!current.payload.id) return { message: "Couldn't find this album's RYM id, so no similar albums yet." };
      const all = await store.get("sidebar:similar");
      const rec = all && all[current.payload.id];
      if (rec && rec.items.length) return { items: rec.items };
      // Not saved yet: ask the album's RYM tab to load and read its Suggestions.
      let res;
      try {
        res = await api.runtime.sendMessage({ type: "to-rym", tabId: current.tabId, msg: { type: "load-similar", id: current.payload.id, href: current.payload.href } });
      } catch {
        res = null;
      }
      if (res && res.items && res.items.length) return { items: res.items };
      return { message: `Couldn't load suggestions (${(res && res.error) || "no response"}).` };
    },
    // (the section's title carries the artist's name)
    // Other albums by the current artist (their RYM artist page, kept a week per artist).
    async artist() {
      if (!current) return { message: "Play an album to see more by its artist." };
      const m = /^\/release\/[^/]+\/([^/]+)\//.exec(new URL(current.payload.href || "https://x/").pathname);
      if (!m) return { message: "Play an album to see more by its artist." };
      const path = `/artist/${m[1]}`;
      const skip = new URL(current.payload.href).pathname;
      const all = (await store.get("sidebar:artist2")) || {};
      const rec = all[path];
      setArtistHead((rec && rec.name) || current.payload.artist);
      const fresh = rec && rec.name && rec.items && rec.items.length && Date.now() - rec.t < 7 * 24 * H;
      let items = rec && rec.items;
      if (!fresh) {
        toast(`Reading ${current.payload.artist || "the artist"}'s page…`);
        const res = await api.runtime.sendMessage({ type: "to-rym", tabId: current.tabId, msg: { type: "fetch-artist", path, name: current.payload.artist, skip: "" } }).catch(() => null);
        if (res && res.items && res.items.length) {
          items = res.items;
          all[path] = { t: Date.now(), items, name: res.name || "" };
          setArtistHead(res.name || current.payload.artist);
          const keys = Object.keys(all);
          if (keys.length > 40) keys.sort((a, b) => all[a].t - all[b].t).slice(0, keys.length - 40).forEach((k) => delete all[k]);
          store.set("sidebar:artist2", all);
        } else if (!items) return failed({ label: "the artist's page", error: (res && res.error) || "no response", page: `https://rateyourmusic.com${path}` });
      }
      items = items.filter((i) => new URL(i.href).pathname !== skip);
      return items.length ? { items } : { message: "No other albums or EPs by this artist." };
    },
    // Top albums: the chart picked in the section's dropdown (this year by default); more pages load on "Show more".
    async charts() {
      await chartSelReady;
      const path = chartSel;
      const all = (await store.get("sidebar:charts")) || {};
      let rec = all[path];
      const ok = rec && healthy(rec.items);
      if (!ok || Date.now() - (rec.t || 0) > 6 * 3600e3) {
        const reread = async () => {
          const res = await api.runtime.sendMessage({ type: "to-rym", tabId: current && current.tabId, msg: { type: "fetch-chart", path } }).catch(() => null);
          if (res && res.items && healthy(res.items)) {
            const fresh = (await store.get("sidebar:charts")) || {};
            fresh[path] = { t: Date.now(), items: res.items, pages: res.pages || 1, loaded: 1 };
            const keys = Object.keys(fresh);
            if (keys.length > 20) keys.sort((a, b) => fresh[a].t - fresh[b].t).slice(0, keys.length - 20).forEach((k) => delete fresh[k]);
            await store.set("sidebar:charts", fresh);
            return fresh[path];
          }
          return { error: (res && res.error) || "the page had no albums on it" };
        };
        if (ok) reread().then((r) => r.items && path === chartSel && refreshOpenList("charts")); // stale: show it, refresh behind
        else {
          toast(`Reading ${chartLabel(path)}…`);
          const r = await reread();
          if (!r.items) return failed({ label: `the ${chartLabel(path)} chart`, error: r.error, page: `https://rateyourmusic.com${path}` });
          rec = r;
        }
      }
      return { items: rec.items.filter(goodTitle), morePages: (rec.loaded || 1) < (rec.pages || 1) };
    },
    async recommended() {
      const d = await listData("recommended");
      return d.items ? d : failed(d);
    },
    async challenge() {
      const d = await listData("challenge");
      return d.items ? d : failed(d);
    },
    // /new-music/ (saved when you visit it, else fetched through a RYM tab), minus videos, minus anything Spotify
    // doesn't have (checked fuzzily by the background; answers are cached for a week). Re-checked every 6 hours.
    newmusic() {
      return spotifyOnly("newmusic", "Nothing from the new-music page is on Spotify right now.");
    },
    // "Top listening" on /new-music/ (Releases tab): saved when you visit the page, re-read twice a day.
    toplistening() {
      return spotifyOnly("toplistening", "Nothing in RYM's Top listening is on Spotify right now.");
    },
    // Pages of your collection filtered to 3.5-5 stars. First open: page 1. After that at most one more
    // random page per day (so the pick widens slowly without hammering RYM).
    async favorites() {
      const rec = (await store.get(FAVS_KEY)) || { pages: 0, got: {}, t: 0 };
      const loaded = Object.keys(rec.got || {}).length;
      const missing = [];
      for (let p = 1; p <= rec.pages; p++) if (!rec.got[p]) missing.push(p);
      const want = !loaded ? 1 : missing.length && Date.now() - rec.t > FAVS_TTL ? missing[Math.floor(Math.random() * missing.length)] : 0;
      const fetchPage = async (page) => {
        const res = await api.runtime.sendMessage({ type: "to-rym", tabId: current && current.tabId, msg: { type: "fetch-favorites", page } }).catch(() => null);
        if (!res || !res.items) return (res && res.error) || "no response";
        const now = (await store.get(FAVS_KEY)) || { pages: 0, got: {}, t: 0 };
        now.got = { ...(now.got || {}), [page]: res.items };
        now.pages = Math.max(res.pages || 1, now.pages || 0);
        now.t = Date.now();
        await store.set(FAVS_KEY, now);
        return "";
      };
      if (want && loaded) fetchPage(want).then((err) => !err && refreshOpenList("favorites")); // widen in the background
      let error = "";
      if (want && !loaded) {
        toast("Reading your 3.5+ star albums…");
        error = await fetchPage(want);
      }
      const items = Object.values(((await store.get(FAVS_KEY)) || {}).got || {}).flat();
      if (!items.length) return failed({ label: "your 3.5+ star albums", error: error || "none found", page: "https://rateyourmusic.com/" });
      return { items: shuffle(items) };
    },
    // History: what you played here (even if too briefly to count on RYM) merged with your RYM play history, newest
    // first, one entry per album (its most recent play wins).
    async history() {
      let rym = [];
      try {
        const r = await listData("history");
        rym = (r && r.items) || [];
      } catch {}
      const items = mergeHistory(played, rym);
      return items.length ? { items } : { message: "Albums you listen to will show up here." };
    },
  };

  // Local plays have an exact time (`at`); RYM's list has only the day (`date`) and is newest first, so within a day
  // its order is kept and it sorts just after midnight, below anything played here that day.
  function mergeHistory(local, rym) {
    const by = new Map();
    const take = (item, ts) => {
      const k = pathKey(item.href) || item.href;
      const o = by.get(k);
      if (!o) return by.set(k, { ...item, ts });
      const win = ts > o.ts ? { ...o, ...item } : { ...item, ...o };
      by.set(k, { ...win, ts: Math.max(ts, o.ts), artUrl: win.artUrl || o.artUrl || item.artUrl || "", id: win.id || o.id || item.id || "" });
    };
    local.forEach((p) => take(p, p.at || 0));
    rym.forEach((r, i) => take(r, r.date ? r.date + (rym.length - i) : -i));
    return [...by.values()].sort((a, b) => b.ts - a.ts).slice(0, 300);
  }

  // 🎲: play a random entry. In lists of new music, skip albums you've already rated: known from the
  // list itself or from ratings seen before, otherwise from loading the album (a few tries at most).
  async function dice(kind, acc, preset) {
    const my = ++token;
    let result;
    try {
      result = preset || (await SOURCES[kind]());
    } catch (e) {
      result = { message: String((e && e.message) || e) };
    }
    if (my !== token) return;
    if (!result.items) {
      openList(acc); // shows the message
      return;
    }
    $("empty").hidden = true;
    $("now").hidden = false;
    $("tabs").textContent = "";
    $("body").className = "hint";
    $("body").textContent = "Picking something…";
    loading(true);
    const skipRated = kind !== "history" && kind !== "favorites";
    let tries = 0;
    for (const item of shuffle(kind === "history" ? result.items : result.items.filter((i) => !isVideo(i))).filter(goodTitle)) {
      if (skipRated && isRated(item)) continue;
      if (tries++ >= 8) {
        $("body").textContent = "Tried 8 albums and they were all rated. Try again.";
        loading(false);
        return;
      }
      const res = await loadReleaseWithStatus(item, my, "Picking something…");
      if (my !== token) return;
      if (!res || !res.payload) {
        if (res && /open a rateyourmusic|paused/.test(res.error || "")) {
          $("body").textContent = `Couldn't load (${res.error}).`;
          loading(false);
          return;
        }
        continue;
      }
      const p = res.payload;
      if (skipRated && p.ratingKnown && p.rating > 0) {
        noteRating(item.href, p.rating, true, p.id);
        continue;
      }
      render({ ...withSpotify(item, p), tabId: res.tabId });
      return;
    }
    $("body").textContent = skipRated ? "Everything in this list is already rated." : "Nothing to play.";
    loading(false);
  }

  // After a few seconds of "Loading…", say what it is waiting on (the background reports its steps) and for how long.
  let loadSeq = 0; // numbers album requests so the background and the page can drop the ones you moved on from
  function watchLoading(my, label, startedAt = Date.now()) {
    const tick = () => {
      if (my !== token) return stop();
      const s = Math.round((Date.now() - startedAt) / 1000);
      if (s < 3) return;
      const st = taskStatus.t >= startedAt - 500 ? taskStatus.text : "";
      $("body").textContent = `${label} ${s} s${st ? ` — ${st}` : " — waiting for RYM"}`;
    };
    const timer = setInterval(tick, 1000);
    const stop = () => clearInterval(timer);
    return stop;
  }
  async function loadReleaseWithStatus(item, my, label) {
    const seq = ++loadSeq;
    const stop = watchLoading(my, label);
    try {
      const res = await Promise.race([
        api.runtime.sendMessage({ type: "to-rym", tabId: current && current.tabId, seq, msg: { type: "load-release", item: { ...item, seq } } }).catch(() => null),
        new Promise((r) => setTimeout(() => r({ error: `timed out after 50 s${taskStatus.text ? ` (last: ${taskStatus.text})` : ""}` }), 50000)),
      ]);
      return res;
    } finally {
      stop();
    }
  }

  async function playItem(item, row) {
    const my = ++token;
    holdPlace(row);
    loading(true);
    $("empty").hidden = true;
    $("now").hidden = false;
    $("tabs").textContent = "";
    $("body").textContent = "Loading…";
    $("body").className = "hint";
    taskStatus = { text: "", t: 0 };
    const res = await loadReleaseWithStatus(item, my, "Loading…");
    if (my !== token) return;
    if (res && res.payload) render({ ...withSpotify(item, res.payload), tabId: res.tabId });
    else {
      $("body").textContent = `Couldn't load that album (${(res && res.error) || "no response"}).`;
      loading(false);
      settlePlace();
    }
  }

  // ---- Playlists: your saved Spotify playlists (plus the built-in "Essential albums") ----
  // Each playlist opens into its albums (one row per album). They are for completion: albums you've rated or reviewed
  // are faded and never picked by the dice. A playlist album has no RYM address, so one is guessed from its names
  // (the album is then loaded like any other; if RYM has no such page the Spotify album itself is played).
  const flatName = (s) => String(s || "").toLowerCase().normalize("NFKD").replace(/\p{M}/gu, "").replace(/[^\p{L}\p{N}]+/gu, "");
  const baseTitle = (s) => flatName(String(s || "").replace(/\(.*?\)|\[.*?\]/g, " ").replace(/\s[-–—:]\s.*$/, " ").replace(/\b(deluxe|expanded|remaster(ed)?|anniversary|edition|bonus|super|legacy)\b/gi, " "));
  const firstArtist = (s) => String(s || "").split(/,|&| feat\.? | and /i)[0];
  const doneKey = (artist, title) => `${flatName(firstArtist(artist).replace(/^the /i, ""))}|${baseTitle(title)}`;
  const slugOf = (s) => String(s || "").toLowerCase().normalize("NFKD").replace(/\p{M}/gu, "").replace(/&/g, "and").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  const guessHref = (artist, title) => `https://rateyourmusic.com/release/album/${slugOf(firstArtist(artist))}/${slugOf(String(title).replace(/\s*[\[(].*?[\])]\s*/g, " "))}/`;
  // Everything you've rated or reviewed, as artist|title keys: the collection, ratings seen anywhere, reviews.
  async function doneIndex() {
    const done = new Set();
    const addPath = (p) => {
      const m = /^\/release\/[^/]+\/([^/]+)\/([^/]+)\/?$/.exec(String(p).toLowerCase());
      if (!m) return;
      done.add(`path:${m[0].replace(/\/?$/, "/")}`);
      done.add(`${flatName(decodeURIComponent(m[1]).replace(/^the-/, ""))}|${baseTitle(decodeURIComponent(m[2]).replace(/-/g, " "))}`);
    };
    const lib = (await store.get("sidebar:ratedlib")) || {};
    for (const [k, v] of Object.entries(lib)) {
      if (!Array.isArray(v) || !(v[0] > 0)) continue;
      done.add(doneKey(v[2], v[1]));
      addPath(k);
    }
    for (const [k, r] of Object.entries(ratings)) if (k.startsWith("p:") && r > 0) addPath(k.slice(2));
    // Reviewing needs a rating, so every review is also in the library above; this just catches ones not synced yet.
    for (const [k, r] of Object.entries(reviews)) if (r && r.reviewed) addPath(k);
    return done;
  }
  const pathDone = (done, href) => {
    try {
      return done.has(`path:${new URL(href, "https://rateyourmusic.com").pathname.toLowerCase().replace(/\/?$/, "/")}`);
    } catch {
      return false;
    }
  };
  const isDone = (done, x) => pathDone(done, x.href) || done.has(x.dk || doneKey(x.artist, x.title));
  const plItem = (done, x) => ({
    title: x.title,
    artist: x.artist,
    href: guessHref(x.artist, x.title),
    artUrl: x.artUrl || "",
    spotify: x.spotifyId ? `https://open.spotify.com/album/${x.spotifyId}` : "",
    dk: doneKey(x.artist, x.title),
    rated: done.has(doneKey(x.artist, x.title)),
  });
  // The playlist's own Spotify album comes first, so that's what plays even when RYM lists other editions.
  function withSpotify(item, payload) {
    if (!item || !item.spotify || !payload) return payload;
    const entries = (payload.entries || []).filter((e) => e.href !== item.spotify);
    return { ...payload, entries: [{ service: "spotify", href: item.spotify }, ...entries] };
  }
  const builtinItems = (list, done) => (list || []).map(([artist, title]) => plItem(done, { artist, title }));
  const essentialItems = (done) => builtinItems(globalThis.EYM_ESSENTIAL, done);
  const plCache = new Map(); // playlist id -> albums (kept while the panel is open)
  SOURCES.playlists = async () => {
    const done = await doneIndex();
    const rl = await api.runtime.sendMessage({ type: "to-rym", tabId: current && current.tabId, msg: { type: "fetch-rymlists" } }).catch(() => null);
    return { items: essentialItems(done), items21: builtinItems(globalThis.EYM_ESSENTIAL_21, done), done, rymLists: (rl && rl.lists) || [], rymError: rl && rl.error };
  };
  // Keep the faded rows and the "N to go" counts in step with what you rate/review while the panel is open.
  let plTimer;
  function refreshPlaylists() {
    clearTimeout(plTimer);
    plTimer = setTimeout(async () => {
      const wraps = document.querySelectorAll(".pl");
      if (!wraps.length) return;
      const done = await doneIndex();
      for (const w of wraps) {
        const items = w._items || [];
        for (const it of items) it.rated = it.rated || isDone(done, it);
        for (const row of w.querySelectorAll(".item[data-href]")) {
          const r = isDone(done, { href: row.dataset.href, dk: row.dataset.dk }) || row.dataset.rated === "1";
          if (r) row.dataset.rated = "1";
          row.classList.toggle("rated", r);
        }
        if (items.length && w._label) w._label(items);
      }
    }, 250);
  }
  function fillPlaylists(acc, result) {
    const body = acc.querySelector(".acc-body");
    body.textContent = "";
    if (!result.items) {
      const p = document.createElement("p");
      p.className = "hint";
      p.textContent = result.message || "Couldn't read your playlists.";
      body.append(p);
      return;
    }
    const mk = (tag, cls, text) => {
      const n = document.createElement(tag);
      if (cls) n.className = cls;
      if (text != null) n.textContent = text;
      return n;
    };
    // Playlist cover: its own image, else the first album's cover (RYM's, then Spotify's if RYM's won't load here).
    const setCover = (img, cover, first) => {
      let stage = 0;
      const spotify = (it) => {
        if (!it || !it.title) return img.classList.add("noart");
        api.runtime
          .sendMessage({ type: "cover-art", item: { href: it.href, title: it.title, artist: it.artist } })
          .then((r) => (r && r.url ? ((img.src = r.url), img.classList.remove("noart")) : img.classList.add("noart")))
          .catch(() => img.classList.add("noart"));
      };
      img.addEventListener("error", async () => {
        if (stage++) return img.classList.add("noart");
        spotify(await first());
      });
      img.addEventListener("load", () => {
        if (img.naturalWidth <= 2) img.dispatchEvent(new Event("error"));
        else img.classList.remove("noart");
      });
      if (cover) img.src = cover;
      else first().then((it) => (it && it.artUrl ? ((stage = 0), (img.src = it.artUrl)) : spotify(it)));
    };
    const addPlaylist = (name, image, count, load, firstItem, into = body) => {
      const wrap = mk("div", "pl");
      const head = mk("div", "pl-head");
      const img = mk("img");
      img.referrerPolicy = "no-referrer";
      img.loading = "lazy";
      img.classList.add("noart");
      setCover(img, image, firstItem || (async () => null));
      const lbl = mk("span", "lbl");
      lbl.append(mk("span", "t", name), mk("span", "a", count));
      const die = mk("button", "dice");
      die.type = "button";
      die.innerHTML = dieFace(`playlist:${name}`);
      die.title = "Play a random album from this playlist";
      head.append(img, lbl, die);
      const sub = mk("div", "acc pl-sub");
      sub.dataset.kind = "playlist";
      sub.hidden = true;
      sub.append(mk("div", "acc-body"));
      wrap.append(head, sub);
      wrap._label = (items) => {
        const el = lbl.querySelector(".a");
        const left = items.filter((i) => !i.rated).length;
        el.textContent = `${items.length} albums · ${left} to go`;
      };
      const albums = async () => {
        const r = await load();
        if (r && r.items) {
          wrap._items = r.items;
          wrap._label(r.items);
        }
        return r;
      };
      head.addEventListener("click", async (e) => {
        if (e.target.closest(".dice")) return;
        if (!sub.hidden) {
          sub.hidden = true;
          wrap.classList.remove("open");
          return;
        }
        sub.hidden = false;
        wrap.classList.add("open");
        sub.querySelector(".acc-body").textContent = "Loading…";
        fillList(sub, "playlist", await albums());
        refreshPlaylists();
      });
      die.addEventListener("click", async (e) => {
        e.stopPropagation();
        dice("playlist", acc, await albums());
      });
      into.append(wrap);
      return wrap;
    };
    const doneSet = result.done || new Set();
    for (const [name, items] of [["Essential albums", result.items], ["Essential albums of the 21st century", result.items21 || []]]) {
      if (!items.length) continue;
      const left = items.filter((i) => !i.rated).length;
      const w = addPlaylist(name, "", `${items.length} albums · ${left} to go`, async () => {
        const d = await doneIndex();
        for (const it of items) it.rated = isDone(d, it);
        return { items };
      }, async () => items[0]);
      w._items = items;
    }
    for (const l of result.rymLists || []) {
      addPlaylist(l.name, "", `RYM list · ${l.owner}${l.fav ? " · favorited" : ""}`, async () => {
        let list = plCache.get(l.path);
        if (!list) {
          const r = await api.runtime.sendMessage({ type: "to-rym", tabId: current && current.tabId, msg: { type: "fetch-rymlist", path: l.path } }).catch(() => null);
          if (!r || !r.items) return { message: `Couldn't read that list (${(r && r.error) || "no response"}).` };
          list = r.items;
          plCache.set(l.path, list);
        }
        const d = await doneIndex();
        return { items: list.map((x) => ({ ...x, dk: doneKey(x.artist, x.title), rated: isDone(d, x) })) };
      }, async () => {
        const hit = plCache.get(l.path) || plCache.get(`first:${l.path}`);
        if (hit) return hit[0];
        const r = await api.runtime.sendMessage({ type: "to-rym", tabId: current && current.tabId, msg: { type: "fetch-rymlist", path: l.path, maxPages: 1 } }).catch(() => null);
        if (r && r.items) plCache.set(`first:${l.path}`, r.items);
        return r && r.items && r.items[0];
      });
    }
    // Spotify playlists: a collapsed folder that isn't loaded (slow, rarely used) until it's opened.
    const folder = mk("div", "pl-folder");
    const fhead = mk("button", "pl-folder-head", "Spotify playlists");
    fhead.type = "button";
    const fbox = mk("div", "pl-folder-box");
    fbox.hidden = true;
    folder.append(fhead, fbox);
    body.append(folder);
    let loaded = false;
    const loadSpotify = async () => {
      fbox.textContent = "Loading…";
      const sp = (await api.runtime.sendMessage({ type: "spotify-playlists" }).catch(() => null)) || {};
      const st = await api.runtime.sendMessage({ type: "spotify-status" }).catch(() => null);
      fbox.textContent = "";
      const connected = !!(st && st.connected);
      if (connected && sp.scopeOk && !(sp.playlists || []).length) fbox.append(mk("p", "hint", "No saved playlists."));
      for (const p of sp.playlists || []) {
        addPlaylist(p.name, p.image, `${p.total} tracks${p.owner ? " · " + p.owner : ""}`, async () => {
          let list = plCache.get(p.id);
          if (!list) {
            const r = await api.runtime.sendMessage({ type: "spotify-playlist-items", id: p.id }).catch(() => null);
            if (!r || !r.items) return { message: `Couldn't read that playlist (${(r && r.error) || "no response"}).` };
            list = r.items;
            plCache.set(p.id, list);
          }
          const d = await doneIndex();
          const items = list.map((x) => plItem(d, x));
          return items.length ? { items } : { message: "No albums in this playlist." };
        }, null, fbox);
      }
      if (!connected || !sp.scopeOk) {
        fbox.append(mk("p", "hint", connected ? "Spotify needs permission to read your playlists." : "Connect Spotify to see your playlists."));
        const b = mk("button", "more", connected ? "Allow reading playlists" : "Connect Spotify");
        b.type = "button";
        b.addEventListener("click", async () => {
          const r = await api.runtime.sendMessage({ type: "spotify-connect" }).catch(() => null);
          if (r && r.ok) loadSpotify();
          else b.textContent = `Couldn't connect: ${(r && r.error) || "cancelled"}`;
        });
        fbox.append(b);
      }
      refreshPlaylists();
    };
    fhead.addEventListener("click", () => {
      fbox.hidden = !fbox.hidden;
      folder.classList.toggle("open", !fbox.hidden);
      if (!fbox.hidden && !loaded) {
        loaded = true;
        loadSpotify();
      }
    });
    refreshPlaylists();
  }

  function fillList(acc, kind, result) {
    if (kind === "playlists") return fillPlaylists(acc, result);
    const body = acc.querySelector(".acc-body");
    body.textContent = "";
    if (kind === "charts") body.append(chartPicker(acc));
    if (!result.items) {
      const p = document.createElement("p");
      p.className = "hint";
      p.textContent = result.message;
      body.append(p);
      if (result.retry) {
        const row = document.createElement("div");
        row.className = "retry-row";
        const again = document.createElement("button");
        again.type = "button";
        again.className = "more";
        again.textContent = "Try again";
        again.addEventListener("click", () => {
          openList(acc);
        });
        row.append(again);
        if (result.page) {
          const open = document.createElement("button");
          open.type = "button";
          open.className = "more";
          open.textContent = "Open the page";
          open.title = "Opening it fills this list";
          open.addEventListener("click", () => api.tabs && api.tabs.create({ url: result.page }));
          row.append(open);
        }
        body.append(row);
      }
      return;
    }
    const items = (kind === "history" ? result.items : result.items.filter((i) => !isVideo(i))).filter(goodTitle);
    // Two columns. Show twice as many rows as fit in the window; "Show more" extends past it (the page then scrolls).
    const top = body.getBoundingClientRect().top;
    const fit = Math.max(12, Math.floor((window.innerHeight - top - 48) / ROW) * 4);
    let shown = Math.min(items.length, fit);
    const list = document.createElement("div");
    list.className = "grid";
    const more = document.createElement("button");
    more.type = "button";
    more.className = "more";
    more.textContent = "Show more";
    const paint = () => {
      list.textContent = "";
      for (const item of items.slice(0, shown)) {
        const row = document.createElement("div");
        row.className = "item";
        row.title = `${item.artist ? item.artist + " — " : ""}${item.title}`;
        const img = document.createElement("img");
        img.referrerPolicy = "no-referrer";
        img.loading = "lazy";
        const cands = [artOk[item.href], item.artUrl, ...(item.artAlts || [])].filter((u, k, a) => u && !PLACEHOLDER_ART.test(u) && a.indexOf(u) === k);
        // Whatever cover finally loads is remembered for this album, so next time it shows straight away.
        // (A 1px "image" is RYM's lazy-load placeholder: it loads fine but isn't a cover, so treat it as a failure.)
        img.addEventListener("load", () => {
          if (img.naturalWidth <= 2 || img.naturalHeight <= 2) {
            if (artOk[item.href] === img.src) delete artOk[item.href];
            return img.dispatchEvent(new Event("error"));
          }
          if (img.src && img.src !== item.artUrl) noteArt(item.href, img.src);
        });
        let tried = 0;
        let askedSpotify = false;
        const spotifyArt = () => {
          // RYM's image host wouldn't serve it here: use Spotify's cover of the same album.
          if (askedSpotify) return img.classList.add("noart");
          askedSpotify = true;
          api.runtime
            .sendMessage({ type: "cover-art", item: { href: item.href, title: item.title, artist: item.artist } })
            .then((r) => {
              if (r && r.url) img.src = r.url;
              else img.classList.add("noart");
            })
            .catch(() => img.classList.add("noart"));
        };
        img.addEventListener("error", () => {
          if (++tried < cands.length) img.src = cands[tried];
          else spotifyArt();
        });
        if (cands.length) img.src = cands[0];
        else spotifyArt();
        const label = document.createElement("span");
        label.className = "lbl";
        const t = document.createElement("span");
        t.className = "t";
        t.textContent = item.title;
        label.append(t);
        if (item.artist) {
          const a = document.createElement("span");
          a.className = "a";
          a.textContent = item.artist;
          label.append(a);
        }
        row.append(img, label);
        row.addEventListener("click", () => playItem(item, row));
        row.dataset.href = item.href;
        if (item.id) row.dataset.id = item.id;
        if (item.rated) row.dataset.rated = "1";
        if (item.dk) row.dataset.dk = item.dk;
        if (kind !== "history" && kind !== "favorites" && isRated(item)) row.classList.add("rated");
        if (kind === "recommended" || kind === "challenge") {
          const x = document.createElement("button");
          x.type = "button";
          x.className = "x";
          x.textContent = "✕";
          x.title = "Exclude from recommendations";
          x.addEventListener("click", (e) => {
            e.stopPropagation();
            exclude(kind, item, items);
            shown = Math.min(shown, items.length);
            paint();
          });
          row.append(x);
        }
        list.append(row);
      }
      more.hidden = shown >= items.length && !(kind === "charts" && result.morePages);
    };
    more.addEventListener("click", () => {
      if (kind === "charts" && shown >= items.length && result.morePages) return chartMore(); // next chart page
      shown = Math.min(items.length, kind === "charts" ? Infinity : 200);
      paint();
    });
    paint();
    body.append(list, more);
  }

  // The X: press the exclude button on your recommendations page, and drop it from the saved list.
  async function exclude(kind, item, items) {
    const at = items.indexOf(item);
    if (at >= 0) items.splice(at, 1);
    api.runtime.sendMessage({ type: "to-rym", urlPart: "/recommendations/", msg: { type: "exclude", id: item.id } }).catch(() => {});
    const all = await store.get("sidebar:lists");
    if (all && all[kind]) {
      all[kind].items = all[kind].items.filter((i) => i.id !== item.id);
      store.set("sidebar:lists", all);
    }
  }

  async function openList(acc, quiet) {
    for (const other of document.querySelectorAll(".acc.open")) {
      if (other !== acc) closeList(other);
    }
    acc.classList.add("open");
    const body = acc.querySelector(".acc-body");
    body.hidden = false;
    if (!quiet || !body.firstChild) body.textContent = "Loading…";
    const kind = acc.dataset.kind;
    let result;
    try {
      result = await SOURCES[kind]();
    } catch (e) {
      result = { message: String((e && e.message) || e) };
    }
    if (acc.classList.contains("open")) fillList(acc, kind, result);
  }

  function closeList(acc) {
    acc.classList.remove("open");
    acc.querySelector(".acc-body").hidden = true;
  }

  function refreshOpenList(kind) {
    const acc = document.querySelector(`.acc[data-kind="${kind}"].open`);
    if (acc) openList(acc, true);
  }

  for (const acc of document.querySelectorAll(".acc")) {
    const head = acc.querySelector(".acc-head");
    const bar = document.createElement("div");
    bar.className = "acc-bar";
    head.before(bar);
    bar.append(head);
    const die = document.createElement("button");
    die.type = "button";
    die.className = "dice";
    die.innerHTML = dieFace(acc.dataset.kind);
    die.title = "Play a random one";
    die.addEventListener("click", () => dice(acc.dataset.kind, acc));
    const go = document.createElement("button");
    go.type = "button";
    go.className = "open-page";
    go.innerHTML =
      '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/></svg>';
    go.title = "Open this page on RYM";
    go.addEventListener("click", async () => {
      const url = await pageUrl(acc.dataset.kind);
      if (url) window.open(url, "_blank", "noopener");
    });
    if (acc.dataset.kind === "playlists") bar.append(go); // each playlist has its own dice
    else bar.append(die, go);
    head.addEventListener("click", () => {
      if (acc.classList.contains("open")) closeList(acc);
      else openList(acc);
    });
  }

  // Lists the RYM pages publish while this panel is open.
  if (api.storage.onChanged) {
    api.storage.onChanged.addListener((changes) => {
      if (changes["sidebar:lists"]) {
        refreshOpenList("recommended");
        refreshOpenList("challenge");
      }
      const theirs = (k) => changes[k] && !(Date.now() - (selfWrites[k] || 0) < 3000);
      if (theirs("sidebar:similar")) refreshOpenList("similar");
      if (changes["sidebar:ratedlib"] || changes["sidebar:ratings"] || changes["sidebar:reviews"]) refreshPlaylists();
      if (theirs("sidebar:reviews")) {
        reviews = { ...reviews, ...(changes["sidebar:reviews"].newValue || {}) };
        paintReview();
      }
      if (theirs("sidebar:ratings")) {
        ratings = { ...ratings, ...(changes["sidebar:ratings"].newValue || {}) };
        dimRows();
      }
      if (theirs("sidebar:newmusic")) refreshOpenList("newmusic");
      if (theirs("sidebar:toplistening")) refreshOpenList("toplistening");
      if (theirs("sidebar:rymhist")) refreshOpenList("history");
      if (theirs("sidebar:favs35")) refreshOpenList("favorites");
    });
  }

  // ---- Restore ----
  // Releases before the lists existed kept their history under another key; fold it in once.
  // v1.9.8: art URLs that earlier versions rewrote to a size RYM doesn't have ("/i/300/w/…") never load. Drop them
  // (blank art) and let the favourites / history caches refetch with the right URLs.
  store.get("sidebar:art-fix").then(async (done) => {
    if (done) return;
    const bad = (u) => /\/i\/300\/w\//.test(u || "");
    const fix = (items) => (items || []).forEach((i) => bad(i.artUrl) && (i.artUrl = ""));
    const [pl, lists, sim] = await Promise.all([store.get(PLAYED_KEY), store.get("sidebar:lists"), store.get("sidebar:similar")]);
    if (pl) fix(pl), store.set(PLAYED_KEY, pl), (played = pl);
    if (lists) Object.values(lists).forEach((l) => fix(l.items)), store.set("sidebar:lists", lists);
    if (sim) Object.values(sim).forEach((r) => fix(r.items)), store.set("sidebar:similar", sim);
    store.set(FAVS_KEY, null);
    store.set("sidebar:rymhist", null);
    store.set("sidebar:art-fix", 1);
  });
  store.get("sidebar:ratings").then((r) => {
    // (older versions keyed this by full URL)
    const fixed = {};
    for (const [k, v] of Object.entries(r || {})) fixed[/^[pi]:/.test(k) ? k : pathKey(k)] = v;
    ratings = { ...fixed, ...ratings };
    dimRows();
  });
  store.get("sidebar:reviews").then((r) => {
    reviews = { ...(r || {}), ...reviews };
    paintReview();
  });
  Promise.all([store.get(PLAYED_KEY), store.get(LAST_KEY), store.get("sidebar:history"), store.get("sidebar:migrated")]).then(([p, last, old, done]) => {
    played = p || [];
    if (!done && old && old.length) {
      const have = new Set(played.map((x) => x.href));
      for (const o of old) {
        if (o.href && !have.has(o.href)) {
          played.push({ id: o.id, title: o.title, artist: o.artist, artUrl: o.artUrl, href: o.href });
          have.add(o.href);
        }
      }
      played = played.slice(0, PLAYED_MAX);
      store.set(PLAYED_KEY, played);
    }
    if (!done) store.set("sidebar:migrated", true);
    if (!current && last) render(last, true); // reopened by hand: show it, don't start it
    else if (!current) reveal();
  });

  // ---- One-time import: Spotify follows -> RYM follows (the work runs in the background; see background.js) ----
  (function followsUi() {
    const box = $("follows");
    if (!box) return;
    const ask = (m) => api.runtime.sendMessage(m).catch(() => ({ error: "no answer from the extension" }));
    const el = (tag, cls, text) => {
      const n = document.createElement(tag);
      if (cls) n.className = cls;
      if (text != null) n.textContent = text;
      return n;
    };
    const btn = (text, fn) => {
      const b = el("button", "more", text);
      b.type = "button";
      b.onclick = async () => {
        b.disabled = true;
        try {
          await fn();
        } finally {
          b.disabled = false;
          paint();
        }
      };
      return b;
    };
    let listOpen = false;
    let msg = "";
    const RYM = "https://rateyourmusic.com";
    const LABEL = { matched: "", ambiguous: "check: several with this name", fuzzy: "check: similar name", none: "not found on RYM", error: "RYM didn't answer", pending: "…" };
    async function paint() {
      const s = (await ask({ type: "follow-status" })) || {};
      const job = s.job;
      box.textContent = "";
      const row = el("div", "bk-row");
      box.append(row);
      if (!job) {
        const st = await ask({ type: "spotify-status" });
        row.append(el("span", "bk-text", "Follow the artists you follow on Spotify on RYM too (one-time import)"));
        if (!st || !st.connected || !s.scopeOk) {
          row.append(btn(st && st.connected ? "Allow reading follows" : "Connect Spotify", async () => {
            const r = await ask({ type: "spotify-connect" });
            msg = r && r.ok ? "" : `Couldn't connect: ${(r && r.error) || "unknown error"}`;
          }));
        } else {
          row.append(btn("Start", async () => {
            msg = "Reading your Spotify follows…";
            const r = await ask({ type: "follow-start" });
            msg = r && r.ok ? "" : r && r.error === "reconnect" ? "Spotify needs permission to read your follows: press Allow." : `Couldn't start: ${(r && r.error) || "unknown error"}`;
          }));
        }
        if (msg) box.append(el("div", "bk-msg bk-err", msg));
        return;
      }
      const it = job.items;
      const n = (f) => it.filter(f).length;
      const ticked = n((x) => x.checked && x.rym);
      let text;
      if (job.phase === "matching") text = `Finding your ${it.length} Spotify artists on RYM: ${n((x) => x.status !== "pending")} / ${it.length} · ${n((x) => x.status === "matched")} found`;
      else if (job.phase === "review") text = `${n((x) => x.status === "matched")} of ${it.length} found on RYM · ${n((x) => ["ambiguous", "fuzzy"].includes(x.status))} to check · ${n((x) => x.status === "none")} not found${n((x) => x.status === "error") ? ` · ${n((x) => x.status === "error")} errors` : ""}. Tick who to follow, then press Follow.`;
      else if (job.phase === "following") text = `Following on RYM: ${n((x) => x.checked && x.rym && x.done)} / ${ticked}`;
      else text = `Done: ${n((x) => x.done === "followed")} followed, ${n((x) => x.done === "already")} already followed${n((x) => x.done === "failed") ? `, ${n((x) => x.done === "failed")} failed` : ""}.`;
      row.append(el("span", "bk-text fl-text", text));
      const busy = job.phase === "matching" || job.phase === "following";
      if (busy) row.append(job.running ? btn("Stop", () => ask({ type: "follow-stop" })) : btn("Resume", () => ask({ type: "follow-resume" })));
      if (job.phase === "review" || job.phase === "done") {
        if (ticked && n((x) => x.checked && x.rym && x.done !== "followed" && x.done !== "already")) row.append(btn(`Follow ${n((x) => x.checked && x.rym && !x.done)} on RYM`, () => ask({ type: "follow-go" })));
        if (n((x) => x.status === "error" || (x.status === "none" && !x.rechecked))) row.append(btn("Retry not found / errors", () => ask({ type: "follow-retry" })));
        row.append(btn(job.phase === "done" ? "Clear" : "Cancel", () => ask({ type: "follow-clear" })));
      }
      if (job.note) box.append(el("div", "bk-msg bk-err", job.note));
      const det = el("details", "fl-list");
      det.open = listOpen;
      det.ontoggle = () => (listOpen = det.open);
      det.append(el("summary", "", `Artists (${it.length})`));
      // Ones that need you first, then the sure matches.
      const rank = (x) => ({ ambiguous: 0, fuzzy: 1, error: 2, none: 3, matched: 4, pending: 5 }[x.status] ?? 6);
      const order = it.map((x, i) => i).sort((a, b) => rank(it[a]) - rank(it[b]) || it[a].sp.name.localeCompare(it[b].sp.name));
      for (const i of order) {
        const x = it[i];
        const r = el("div", "fl-row");
        const cb = el("input");
        cb.type = "checkbox";
        cb.checked = !!x.checked;
        cb.disabled = !x.rym || !!x.done || busy;
        cb.onchange = () => ask({ type: "follow-set", i, checked: cb.checked });
        r.append(cb, el("span", "fl-sp", x.sp.name), el("span", "fl-arrow", "→"));
        const choices = (x.cands || []).slice();
        if (x.rym && !choices.some((c) => c.path === x.rym.path)) choices.unshift(x.rym);
        if (x.status !== "matched" && choices.length && !x.done && !busy) {
          const sel = el("select", "fl-pick");
          sel.append(new Option("(none)", ""));
          for (const c of choices) sel.append(new Option(`${c.name} (${c.path.replace("/artist/", "")})`, c.path, false, !!(x.rym && x.rym.path === c.path)));
          sel.onchange = () => {
            const c = choices.find((y) => y.path === sel.value);
            ask({ type: "follow-set", i, rym: c || null, checked: !!c });
          };
          r.append(sel);
        } else if (x.rym) {
          const a = el("a", "fl-rym", x.rym.name);
          a.href = RYM + x.rym.path;
          a.target = "_blank";
          a.rel = "noopener";
          r.append(a);
        } else r.append(el("span", "fl-rym", "—"));
        const st = x.done ? { followed: "followed ✓", already: "already followed", failed: `failed: ${x.error || ""}` }[x.done] : LABEL[x.status] || "";
        if (st) r.append(el("span", `fl-st${x.done === "failed" || x.status === "error" ? " bk-err" : ""}`, st));
        det.append(r);
      }
      box.append(det);
    }
    let timer = null;
    api.storage.onChanged.addListener((changes, area) => {
      if (area !== "local" || !(changes["follow:job"] || changes["sp:auth"])) return;
      clearTimeout(timer);
      timer = setTimeout(paint, 250);
    });
    paint();
  })();

  // ---- Cloud backup (jkprilfools.com account) ----
  (function backupUi() {
    const box = $("backup");
    if (!box) return;
    const ask = (m) => api.runtime.sendMessage(m).catch(() => ({ error: "no answer from the extension" }));
    const ago = (t) => {
      const s = Math.max(0, (Date.now() - t) / 1000);
      return s < 90 ? "just now" : s < 5400 ? `${Math.round(s / 60)} min ago` : s < 129600 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} days ago`;
    };
    const el = (tag, cls, text) => {
      const n = document.createElement(tag);
      if (cls) n.className = cls;
      if (text != null) n.textContent = text;
      return n;
    };
    let open = false;
    let pending = null; // { challenge } while an email code is needed
    let msg = "";
    async function paint() {
      const s = await ask({ type: "backup-status" });
      box.textContent = "";
      const row = el("div", "bk-row");
      if (s && s.loggedIn) {
        row.append(el("span", "bk-text", `Backed up to jkprilfools.com as ${s.username}${s.last ? ` · ${ago(s.last)}` : ""}`));
        const sync = el("button", "more", "Restore & sync");
        sync.type = "button";
        sync.onclick = async () => {
          sync.disabled = true;
          msg = "Syncing…";
          paint();
          const r = await ask({ type: "backup-sync" });
          msg = r && r.ok ? "" : `Couldn't sync: ${(r && r.error) || "unknown error"}`;
          paint();
        };
        const out = el("button", "more", "Log out");
        out.type = "button";
        out.onclick = async () => {
          await ask({ type: "backup-logout" });
          paint();
        };
        row.append(sync, out);
        box.append(row);
        if (s.error || msg) box.append(el("div", "bk-msg bk-err", msg || s.error));
        return;
      }
      const toggle = el("button", "more", open ? "Cancel" : "Back up to your jkprilfools.com account");
      toggle.type = "button";
      toggle.onclick = () => {
        open = !open;
        pending = null;
        msg = "";
        paint();
      };
      row.append(toggle);
      box.append(row);
      if (!open) return;
      const form = el("form", "bk-form");
      const user = el("input");
      user.placeholder = "jkprilfools.com username";
      user.autocomplete = "username";
      const pass = el("input");
      pass.type = "password";
      pass.placeholder = "Password";
      pass.autocomplete = "current-password";
      const code = el("input");
      code.placeholder = "Code emailed to you";
      code.inputMode = "numeric";
      const go = el("button", "more", pending ? "Verify" : "Log in");
      go.type = "submit";
      if (pending) form.append(code, go);
      else form.append(user, pass, go);
      form.onsubmit = async (e) => {
        e.preventDefault();
        go.disabled = true;
        msg = "Logging in…";
        const r = await ask(pending ? { type: "backup-login", code: code.value, challenge: pending.challenge } : { type: "backup-login", username: user.value, password: pass.value });
        if (r && r.requires2fa) {
          pending = { challenge: r.challenge };
          msg = "Enter the code emailed to you";
        } else if (r && r.ok) {
          pending = null;
          open = false;
          msg = "";
        } else {
          msg = (r && r.error) || "Login failed";
        }
        paint();
      };
      box.append(form);
      if (msg) box.append(el("div", "bk-msg", msg));
    }
    paint();
  })();
})();
