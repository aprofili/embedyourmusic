// Spotify playback engine: Spotify's embed in a hidden iframe, driven by postMessage. It runs either in the
// side panel (fallback) or in an offscreen document (Chromium), where it keeps playing after the panel closes.
// handle({cmd: "load"|"select"|"toggle"|"get", ...}) -> state snapshot; emit(state, event) reports changes.
(() => {
  function create(host, emit) {
    const frame = document.createElement("iframe");
    frame.className = "sp-frame";
    frame.title = "Spotify player";
    frame.allow = "autoplay; clipboard-write; encrypted-media; fullscreen; picture-in-picture";
    frame.referrerPolicy = "strict-origin-when-cross-origin";
    host.append(frame);

    let tracks = [];
    let limit = Infinity; // songs past this many are collapsed on the panel: never played on their own
    let key = "";
    let rymId = "";
    let about = { href: "", title: "", artist: "" }; // the RYM release (for play history)
    let idx = -1;
    let want = false;
    let st = { seen: false, paused: true, pos: 0, dur: 0 };
    let failed = false;
    let got = 0;
    let readyOnce = false;
    let started = false;
    let fired = false;
    let timers = [];
    let lastToggle = 0;
    let lastEmit = 0;
    let selectedAt = 0;
    let fixes = 0; // reconcile attempts for the current want/actual mismatch
    let repeat = false; // at the end of the last song: back to song 1 and keep playing (else back to song 1, stopped)
    let startAt = 0; // ms into the song to resume from (set by select); posted as a seek until the embed reports it
    let seekTries = 0;
    let seekedAt = 0;
    const heard = new Map();

    const snap = () => ({ key, rymId, ...about, idx, want, seen: st.seen, paused: st.paused, pos: startAt || st.pos, dur: st.dur, got, failed, total: tracks.length, started, repeat });
    const out = (event, force) => {
      const now = Date.now();
      if (!force && !event && now - lastEmit < 700) return;
      lastEmit = now;
      try {
        emit(snap(), event || null);
      } catch {}
    };
    const playing = () => want && st.seen && !st.paused;
    const post = (command, extra) => {
      if (command === "toggle") lastToggle = Date.now();
      try {
        frame.contentWindow.postMessage({ command, ...(extra || {}) }, "*");
      } catch {}
    };
    // Start playback, but never twice in quick succession (two toggles = play then pause).
    const kick = () => {
      if (want && !playing() && Date.now() - lastToggle > 2200) post("toggle");
    };

    // Resuming mid-song: ask the embed to jump there (retried while it reports somewhere else), then drop the target.
    function applyStart() {
      if (!startAt) return;
      if (st.seen && st.pos > 0 && Math.abs(st.pos - startAt) <= 3000) {
        startAt = 0;
        return;
      }
      if (Date.now() - seekedAt < 1200) return;
      if (seekTries >= 6) {
        startAt = 0;
        return;
      }
      seekTries++;
      seekedAt = Date.now();
      post("seek", { timestamp: Math.round(startAt / 1000) });
    }

    function select(i, autoplay, startMs) {
      if (i < 0 || i >= tracks.length) return;
      timers.forEach(clearTimeout);
      timers = [];
      idx = i;
      want = !!autoplay;
      failed = false;
      fixes = 0;
      selectedAt = Date.now();
      st = { seen: false, paused: true, pos: 0, dur: 0 };
      startAt = Number(startMs) > 2000 ? Number(startMs) : 0;
      seekTries = 0;
      seekedAt = 0;
      readyOnce = false;
      frame.src = `https://open.spotify.com/embed/track/${tracks[i].id}?utm_source=embedyourmusic`;
      if (startAt) for (const ms of [1300, 2600, 4200, 6500]) timers.push(setTimeout(applyStart, ms));
      const event = null;
      if (autoplay) {
        // Press play once the embed is up: on its "ready" message, and again a few times in case that is
        // missed (toggle is the command Spotify documents). Stops once it plays.
        for (const ms of [1500, 4000, 6500]) timers.push(setTimeout(kick, ms));
        timers.push(
          setTimeout(() => {
            if (want && !playing()) {
              failed = true;
              out(null, true);
            }
          }, 8000)
        );
      }
      out(event, true);
    }

    function load(m) {
      if (m.key !== key) {
        timers.forEach(clearTimeout);
        timers = [];
        key = m.key;
        idx = -1;
        want = false;
        failed = false;
        started = false;
        fired = false;
        heard.clear();
        startAt = 0;
        st = { seen: false, paused: true, pos: 0, dur: 0 };
        try {
          frame.src = "about:blank";
        } catch {}
      }
      rymId = m.rymId || "";
      about = { href: m.href || "", title: m.title || "", artist: m.artist || "" };
      tracks = (m.tracks || []).map((t) => ({ id: t.id, ms: t.ms }));
      limit = m.limit > 0 ? m.limit : Infinity;
    }

    // What the embed is really doing is the truth; we steer it toward `want` with "toggle" (the command that is known
    // to work) and never send one blindly: a toggle against the wrong state is what froze playback before.
    function reconcile() {
      if (idx < 0 || !st.seen) return;
      const actual = !st.paused;
      if (want === actual) {
        fixes = 0;
        return;
      }
      if (fixes < 4 && Date.now() - lastToggle > 1800) {
        fixes++;
        post("toggle");
      }
    }

    function toggle() {
      if (idx < 0) return select(0, true);
      want = !want;
      fixes = 0;
      lastToggle = 0;
      if (st.seen) reconcile();
      else if (want) kick();
      else post("pause"); // nothing heard from the embed yet
      out(null, true);
    }

    // The song ran out: on to the next one; after the last, back to song 1 (playing again only with repeat on).
    function finished() {
      if (idx + 1 < Math.min(tracks.length, limit)) return select(idx + 1, true);
      return select(0, repeat);
    }

    // Jump to a fraction (0..1) of the current song (Spotify's iFrame API: seek, in seconds).
    function seek(frac) {
      if (idx < 0 || !st.dur || !(frac >= 0)) return;
      const f = Math.min(0.999, frac);
      post("seek", { timestamp: Math.round((f * st.dur) / 1000) });
      st.pos = f * st.dur;
      selectedAtGuard();
      out(null, true);
    }
    const selectedAtGuard = () => {
      // The next progress message may still carry the old position; ended-detection must not read the jump as a finish.
      lastEmit = 0;
    };

    window.addEventListener("message", (e) => {
      if (e.origin !== "https://open.spotify.com" || e.source !== frame.contentWindow) return;
      const d = e.data && typeof e.data === "object" ? e.data : {};
      const p = d.payload || d.data || d;
      got++;
      try {
        if (localStorage.eymDebug) console.log("[EmbedYourMusic] spotify message", e.data);
      } catch {}
      if (d.type === "ready" && want && !readyOnce) {
        readyOnce = true;
        setTimeout(kick, 300);
      }
      if (typeof p.isPaused !== "boolean") return;
      // The previous song's page can still be talking for a moment after the src changes: ignore that.
      if (Date.now() - selectedAt < 900) return;
      // A message from the previous song's page still in flight: ignore it.
      const uri = String(p.playingURI || p.uri || "");
      if (/^spotify:track:/.test(uri) && idx >= 0 && tracks[idx] && !uri.includes(tracks[idx].id)) return;
      const prevPos = st.pos;
      const prevDur = st.dur;
      const wasPlaying = st.seen && !st.paused;
      st = { seen: true, paused: p.isPaused, pos: Number(p.position) || 0, dur: Number(p.duration) || prevDur };
      failed = false;
      // Finished: it stopped at (or snapped back from) the very end -> next song.
      st.at = Date.now();
      const ended = want && st.paused && wasPlaying && prevDur && prevPos >= prevDur - 6000 && (st.pos === 0 || st.pos >= prevDur - 800);
      if (ended) return finished();
      applyStart();
      reconcile();
      out();
    });

    // Wall-clock listening time per song, counted only while the embed says it is playing.
    //  "played"   after 10 s in total: the album goes into the panel's History.
    //  "listened" once 3 songs (fewer if the release is shorter) got 20 s each: RYM's "Currently listening".
    setInterval(() => {
      // The embed can go quiet at the very end without ever reporting a stop: past the song's length = finished.
      if (idx >= 0 && want && st.seen && !st.paused && st.dur && st.at && st.pos + (Date.now() - st.at) >= st.dur + 3500) return finished();
      if (idx < 0 || !want || !st.seen || st.paused) return;
      heard.set(idx, (heard.get(idx) || 0) + 1000);
      const vals = [...heard.values()];
      if (!started && vals.reduce((a, b) => a + b, 0) >= 10000) {
        started = true;
        out("played", true);
      }
      if (!fired && vals.filter((ms) => ms >= 20000).length >= Math.min(3, tracks.length)) {
        fired = true;
        out("listened", true);
      }
    }, 1000);

    return {
      frame,
      handle(m) {
        if (m.cmd === "load") load(m);
        else if (m.cmd === "select") select(m.i, m.autoplay, m.startMs);
        else if (m.cmd === "repeat") repeat = !!m.on;
        else if (m.cmd === "limit") limit = m.n > 0 ? m.n : Infinity;
        else if (m.cmd === "toggle") toggle();
        else if (m.cmd === "seek") seek(m.frac);
        else if (m.cmd === "next") {
          if (idx + 1 < Math.min(tracks.length, limit)) select(idx + 1, true);
        } else if (m.cmd === "prev") {
          if (idx > 0) select(st.pos > 3000 ? idx : idx - 1, true);
        }
        return snap();
      },
    };
  }

  globalThis.__eymSpEngine = { create };
})();
