import { useCallback, useEffect, useRef, useState } from "react";
import Island from "./components/Island.jsx";
import { useMedia } from "./hooks/useMedia.js";
import { useLyrics } from "./hooks/useLyrics.js";
import { useTimer } from "./hooks/useTimer.js";
import { useAlbumTint } from "./hooks/useAlbumTint.js";
import { useTrackSwitch } from "./hooks/useTrackSwitch.js";
import { useFocus } from "./hooks/useFocus.js";
import { isAdPlaying } from "./lib/ads.js";
import { isDateKey } from "./lib/dates.js";
import { beep } from "./lib/beep.js";
import { loadSettings, saveSettings, DEFAULT_SETTINGS } from "./lib/layout.js";

const AUTO_HIDE = 4000;
const COLLAPSE = 2500;
const POPUP = 4000;
const DWELL = 150;
// true = notch kecil tetap tampil terus saat desktop kosong (tidak hilang sendiri), dan
// bersembunyi sendiri begitu ada aplikasi (Chrome, dll.) di depan. Buka panel lewat hover
// tetap seperti biasa. false = perilaku lama sepenuhnya (hilang sendiri setelah beberapa detik).
const AUTO_OPEN = true;

// Di Electron, posisi kursor (hover notch + zona atas) datang dari main process.
// Event mouse DOM hanya dipakai kalau halaman dibuka di browser biasa.
const NATIVE_CURSOR = Boolean(
  typeof window !== "undefined" && window.island?.onCursor,
);

const uid = () => `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

// ===== PENGUKUR FPS (sementara; hapus bersama onPerfToggle di preload dan main.js) =====
// Ctrl+Alt+F menampilkan / menyembunyikan. Menampilkan: fps rata-rata, frame terlama dalam 3 detik
// terakhir, dan jumlah frame yang lebih lambat dari 25 ms (terasa patah).
function PerfMeter() {
  const ref = useRef(null);
  useEffect(() => {
    let raf;
    let last = performance.now();
    let t0 = last;
    let frames = 0;
    const recent = []; // [waktu, lama frame]
    const loop = (now) => {
      recent.push([now, now - last]);
      last = now;
      frames += 1;
      while (recent.length && now - recent[0][0] > 3000) recent.shift();
      if (now - t0 >= 500) {
        const fps = Math.round((frames * 1000) / (now - t0));
        let max = 0;
        let slow = 0;
        for (const [, dt] of recent) {
          if (dt > max) max = dt;
          if (dt > 25) slow += 1;
        }
        if (ref.current) {
          ref.current.textContent = `${fps} fps · terlama ${Math.round(max)} ms · lambat ${slow}`;
        }
        frames = 0;
        t0 = now;
      }
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, []);
  return (
    <div
      ref={ref}
      style={{
        position: "fixed",
        left: 8,
        top: 8,
        padding: "2px 7px",
        borderRadius: 5,
        background: "rgba(0,0,0,0.75)",
        color: "#30d158",
        font: "11px/1.4 ui-monospace, Consolas, monospace",
        pointerEvents: "none",
        zIndex: 99999,
      }}
    >
      mengukur…
    </div>
  );
}
// ===== AKHIR PENGUKUR FPS =====

export default function App() {
  const [expanded, setExpanded] = useState(false);
  const [hidden, setHidden] = useState(false);
  const [slideId, setSlideId] = useState("music");
  const [hovered, setHovered] = useState(false);
  const [zone, setZone] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [popup, setPopup] = useState(false);
  const [tempItems, setTempItems] = useState([]);
  const [notifs, setNotifs] = useState([]);
  const [notifMeta, setNotifMeta] = useState({ ok: false, error: null });
  const [todos, setTodos] = useState([]);
  const [notes, setNotes] = useState([]);
  const [activeNoteId, setActiveNoteId] = useState(null);
  const [settings, setSettings] = useState(() => loadSettings());
  // Aplikasi di depan (dari foreground.js): "desktop" | "app" | null (belum diketahui / tidak tersedia)
  const [fg, setFg] = useState(null);
  const [perf, setPerf] = useState(false); // pengukur FPS (sementara)
  // Desktop kosong: notch kecil tidak ikut auto-hide
  const keepVisible = AUTO_OPEN && fg === "desktop";

  const dwell = useRef(null);
  const leaveTimer = useRef(null);
  const saveTimer = useRef(null);
  const seenNotifIds = useRef(new Set());
  const notifErrorSeen = useRef(null);
  const live = useRef({});
  live.current = { hovered, pinned, notes, expanded, activeNoteId, zone };

  // ====================== DEBUG (hapus setelah bug ketemu) ======================
  // Cermin state terbaru untuk heartbeat ke main process.
  const dbg = useRef({});
  dbg.current = { expanded, hidden, pinned, hovered, zone, popup, slideId, fg };

  // Helper to log scroll positions
  const logScrollPositions = useCallback(() => {
    const d = window.island?.debug;
    if (!d) return;
    const island = document.querySelector(".island");
    const expandedFill = document.querySelector(".expanded-fill");
    const panelViewport = document.querySelector(".panel-viewport");
    const parts = [];
    if (island) parts.push(`island scrollTop=${island.scrollTop} scrollLeft=${island.scrollLeft}`);
    if (expandedFill)
      parts.push(
        `expanded-fill scrollTop=${expandedFill.scrollTop} scrollLeft=${expandedFill.scrollLeft}`,
      );
    if (panelViewport)
      parts.push(
        `panel-viewport scrollTop=${panelViewport.scrollTop} scrollLeft=${panelViewport.scrollLeft}`,
      );
    if (parts.length) d.log(`scroll ${parts.join(" | ")}`);
  }, []);

  // 1) Heartbeat tiap 1 detik + hitungan frame rAF. Main process memakainya untuk
  //    membedakan: JS macet (tidak ada heartbeat) vs compositor/GPU macet (JS hidup,
  //    frame tidak bertambah). 2) Catat setiap pointerdown yang benar-benar sampai
  //    ke halaman: kalau klik tidak tercatat, klik tidak pernah sampai ke renderer.
  useEffect(() => {
    const d = window.island?.debug;
    if (!d) return;
    let frames = 0;
    let raf;
    const loop = () => {
      frames += 1;
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    const beat = setInterval(() => {
      d.beat({
        ...dbg.current,
        frames,
        heapMB: Math.round((performance.memory?.usedJSHeapSize || 0) / 1048576),
      });
      logScrollPositions();
    }, 1000);
    const down = (e) =>
      d.log(
        `pointerdown ${Math.round(e.clientX)},${Math.round(e.clientY)} <${e.target.tagName}.${String(e.target.className).slice(0, 30)}>`,
      );
    window.addEventListener("pointerdown", down, true);
    return () => {
      cancelAnimationFrame(raf);
      clearInterval(beat);
      window.removeEventListener("pointerdown", down, true);
    };
  }, [logScrollPositions]);

  // Catat setiap perubahan state penting (supaya terlihat state mana yang tersangkut)
  useEffect(() => {
    window.island?.debug?.log(
      `state ${JSON.stringify({ expanded, hidden, pinned, hovered, zone, fg })}`,
    );
  }, [expanded, hidden, pinned, hovered, zone, fg]);
  // ==================== AKHIR BLOK DEBUG ====================

  const { media, command: mediaCommand } = useMedia();
  const lyricsFound = useLyrics(media);
  // Saat iklan (Spotify gratis, YouTube, dll.) lirik disembunyikan di notch dan slide Musik
  const adPlaying = isAdPlaying(media, lyricsFound);
  const lyrics = adPlaying ? null : lyricsFound;
  // Animasi loading saat lagu berganti (tombol prev/next, atau lagu berganti sendiri)
  const { switching, begin: beginSwitch } = useTrackSwitch(media, lyricsFound);
  const command = useCallback(
    (cmd) => {
      if (cmd === "next" || cmd === "prev") beginSwitch();
      mediaCommand(cmd);
    },
    [mediaCommand, beginSwitch],
  );
  // Warna notch mengikuti cover album: di notch tertutup saat lirik tampil, dan di slide Musik.
  // Hasilnya di-cache per cover, jadi aman dihitung selama ada lagu.
  const tint = useAlbumTint(
    media,
    Boolean(media?.hasSession && media.title) && !adPlaying,
  );

  const attention = useCallback((id) => {
    if (live.current.hovered || live.current.pinned) return;
    setSlideId(id);
    setExpanded(true);
    setHidden(false);
    setPopup(true);
  }, []);

  const timer = useTimer(
    useCallback(() => {
      beep();
      attention("timer");
    }, [attention]),
  );

  // Timer fokus untuk satu catatan (slide Notes). Waktu habis: bunyi, lalu buka catatannya.
  const focus = useFocus(
    useCallback(
      (id) => {
        beep();
        if (id) setActiveNoteId(id);
        attention("notes");
      },
      [attention],
    ),
  );
  live.current.focusNoteId = focus.noteId;

  // Bentuk notch saat tertutup: lirik (kalau lagu punya lirik ber-timestamp) > musik > fokus > timer > idle
  const compactKind =
    media?.hasSession && media.status === "playing"
      ? lyrics?.synced
        ? "lyric"
        : "music"
      : focus.noteId && !focus.ended
        ? "focus"
        : timer.running
          ? "timer"
          : "idle";

  /* Musik auto-open */
  const seen = useRef({ key: null, status: null });
  useEffect(() => {
    if (!media?.hasSession) {
      seen.current = { key: null, status: null };
      return;
    }
    const key = `${media.app}|${media.title}|${media.artist}`;
    const prev = seen.current;
    seen.current = { key, status: media.status };
    if (
      media.status === "playing" &&
      (prev.status !== "playing" || prev.key !== key)
    ) {
      attention("music");
    }
  }, [media, attention]);

  /* Pengukur FPS (sementara): Ctrl+Alt+F */
  useEffect(() => {
    return window.island?.onPerfToggle?.(() => setPerf((v) => !v));
  }, []);

  /* Tray reveal */
  useEffect(() => {
    return window.island?.onReveal?.(() => {
      setHidden(false);
      setExpanded(true);
      setPopup(true);
    });
  }, []);

  /* Aplikasi di depan: desktop kosong -> notch terbuka; ada aplikasi (Chrome, dll.) -> menutup */
  useEffect(() => {
    if (!AUTO_OPEN) return;
    const api = window.island?.foreground;
    if (!api) return;
    let alive = true;
    const norm = (s) => (s === "desktop" || s === "app" ? s : null);
    Promise.resolve(api.get?.())
      .then((s) => {
        if (alive) setFg(norm(s));
      })
      .catch(() => {});
    const off = api.onUpdate?.((s) => setFg(norm(s)));
    return () => {
      alive = false;
      off?.();
    };
  }, []);

  useEffect(() => {
    if (!AUTO_OPEN) return;
    if (fg === "desktop") {
      // Desktop kosong: munculkan notch kecil (tidak dibuka paksa)
      setHidden(false);
    } else if (fg === "app") {
      // Ada aplikasi di depan: tutup dan sembunyikan. Kalau notch sedang dipakai (kursor di
      // atasnya / sedang mengetik), biarkan timer biasa yang menutupnya setelah selesai.
      const l = live.current;
      if (l.hovered || l.zone || l.pinned) return;
      clearTimeout(leaveTimer.current);
      setExpanded(false);
      setPopup(false);
      setHidden(true);
    }
  }, [fg]);

  /* Auto collapse expanded */
  useEffect(() => {
    if (!expanded || hovered || pinned) return;
    const t = setTimeout(
      () => {
        setExpanded(false);
        setPopup(false);
      },
      popup ? POPUP : COLLAPSE,
    );
    return () => clearTimeout(t);
  }, [expanded, hovered, pinned, popup]);

  /* Auto hide compact */
  useEffect(() => {
    if (expanded || hovered || zone || pinned || hidden || keepVisible) return;
    const t = setTimeout(() => setHidden(true), AUTO_HIDE);
    return () => clearTimeout(t);
  }, [expanded, hovered, zone, pinned, hidden, keepVisible]);

  /* Mouse ignore (hanya fallback di browser; di Electron diatur main process) */
  useEffect(() => {
    if (NATIVE_CURSOR) return;
    if (hidden) {
      window.island?.setIgnoreMouse(true);
      return;
    }
    if (expanded || zone) {
      window.island?.setIgnoreMouse(false);
      return;
    }
    window.island?.setIgnoreMouse(!hovered);
  }, [expanded, hidden, hovered, zone]);

  const onHover = useCallback((v) => {
    setHovered(v);
    if (v) {
      setPopup(false);
      clearTimeout(leaveTimer.current);
    }
  }, []);

  // Kursor ke area atas → tampilkan + buka notch
  const onZoneEnter = () => {
    clearTimeout(dwell.current);
    clearTimeout(leaveTimer.current);
    dwell.current = setTimeout(() => {
      setHidden(false);
      setZone(true);
      setExpanded(true);
      setPopup(false);
    }, DWELL);
  };

  const onZoneLeave = () => {
    clearTimeout(dwell.current);
    setZone(false);
  };

  // Kursor keluar / ke bawah dari island → tutup (kecuali pinned)
  const onIslandHover = useCallback(
    (v) => {
      onHover(v);
      if (v) {
        setHidden(false);
        clearTimeout(leaveTimer.current);
        return;
      }
      // mouse leave island
      if (pinned) return;
      leaveTimer.current = setTimeout(() => {
        setExpanded(false);
        setPopup(false);
      }, 400);
    },
    [onHover, pinned],
  );

  /* Posisi kursor dari main process (hover notch + zona atas layar) */
  const cursorFns = useRef({});
  cursorFns.current = { onIslandHover, onZoneEnter, onZoneLeave };
  useEffect(() => {
    if (!NATIVE_CURSOR) return;
    const prev = { hover: false, zone: false };
    return window.island.onCursor(({ hover, zone }) => {
      window.island?.debug?.log(`onCursor hover=${hover} zone=${zone}`); // DEBUG
      const f = cursorFns.current;
      if (zone !== prev.zone) {
        prev.zone = zone;
        if (zone) f.onZoneEnter();
        else f.onZoneLeave();
      }
      if (hover !== prev.hover) {
        prev.hover = hover;
        f.onIslandHover(hover);
      }
    });
  }, []);

  /* Settings */
  const onSettings = useCallback((next) => {
    setSettings(next);
    saveSettings(next);
    // apply accent to document for eq etc
    document.documentElement.style.setProperty("--accent", next.accent);
  }, []);

  useEffect(() => {
    document.documentElement.style.setProperty("--accent", settings.accent);
  }, [settings.accent]);

  /* Todos (persist) */
  useEffect(() => {
    Promise.resolve(window.island?.todos?.load?.()).then((raw) => {
      try {
        const list = typeof raw === "string" ? JSON.parse(raw || "[]") : [];
        if (Array.isArray(list)) setTodos(list);
      } catch {
        setTodos([]);
      }
    });
  }, []);

  /* Notifikasi Windows (real) */
  useEffect(() => {
    const api = window.island?.notifs;
    let off = () => {};
    const applyData = (data) => {
      if (!data) return;
      setNotifMeta({
        ok: !!data.ok,
        error: data.error || null,
        message: data.message,
      });
      const items = Array.isArray(data.items) ? data.items : [];
      if (Array.isArray(data.items)) setNotifs(items);

      let hasNew = false;
      for (const item of items) {
        if (item?.id === undefined || item?.id === null) continue;
        const id = String(item.id);
        if (seenNotifIds.current.has(id)) continue;
        seenNotifIds.current.add(id);
        hasNew = true;
      }

      const error = data.ok === false ? data.error || null : null;
      const newlyUnavailable =
        ['access_denied', 'api_unavailable', 'helper_unavailable'].includes(error) &&
        notifErrorSeen.current !== error;
      notifErrorSeen.current = error;
      if (hasNew || newlyUnavailable) attention('notif');
    };

    off = api?.onUpdate?.(applyData) || (() => {});
    Promise.resolve(api?.get?.()).then(applyData).catch(() => {});
    return () => off();
  }, [attention]);

  /* Notes */
  useEffect(() => {
    Promise.resolve(window.island?.notes?.load?.()).then((raw) => {
      try {
        const parsed =
          typeof raw === "string"
            ? JSON.parse(raw || "[]")
            : Array.isArray(raw)
              ? raw
              : [];
        if (Array.isArray(parsed) && parsed.length) {
          // Catatan lama tanpa tanggal tetap valid; tanggal rusak dibuang
          setNotes(
            parsed.map((n) =>
              n && n.date && !isDateKey(n.date) ? { ...n, date: undefined } : n,
            ),
          );
          setActiveNoteId(parsed[0].id);
          return;
        }
      } catch {
        if (typeof raw === "string" && raw.trim()) {
          const n = { id: uid(), text: raw, updatedAt: Date.now() };
          setNotes([n]);
          setActiveNoteId(n.id);
          return;
        }
      }
      const n = { id: uid(), text: "", updatedAt: Date.now() };
      setNotes([n]);
      setActiveNoteId(n.id);
    });
  }, []);

  const persistNotes = useCallback((list) => {
    clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => {
      window.island?.notes?.save(JSON.stringify(list));
    }, 400);
  }, []);

  const onNoteChange = useCallback(
    (id, text) => {
      setNotes((list) => {
        const next = list.map((n) =>
          n.id === id ? { ...n, text, updatedAt: Date.now() } : n,
        );
        persistNotes(next);
        return next;
      });
    },
    [persistNotes],
  );

  const onNoteNew = useCallback(() => {
    const n = { id: uid(), text: "", updatedAt: Date.now() };
    setNotes((list) => {
      const next = [n, ...list];
      persistNotes(next);
      return next;
    });
    setActiveNoteId(n.id);
  }, [persistNotes]);

  const onNoteDelete = useCallback(
    (id) => {
      if (live.current.focusNoteId === id) focus.stop();
      setNotes((list) => {
        const next = list.filter((n) => n.id !== id);
        if (next.length === 0) {
          const n = { id: uid(), text: "", updatedAt: Date.now() };
          persistNotes([n]);
          setActiveNoteId(n.id);
          return [n];
        }
        persistNotes(next);
        setActiveNoteId((cur) => (cur === id ? next[0].id : cur));
        return next;
      });
    },
    [persistNotes, focus.stop],
  );

  // Tandai catatan selesai (fokus di catatan itu ikut berhenti) / buka lagi
  const onNoteFinish = useCallback(
    (id) => {
      if (live.current.focusNoteId === id) focus.stop();
      setNotes((list) => {
        const next = list.map((n) =>
          n.id === id ? { ...n, done: true, updatedAt: Date.now() } : n,
        );
        persistNotes(next);
        return next;
      });
    },
    [persistNotes, focus.stop],
  );

  const onNoteReopen = useCallback(
    (id) => {
      setNotes((list) => {
        const next = list.map((n) =>
          n.id === id ? { ...n, done: false, updatedAt: Date.now() } : n,
        );
        persistNotes(next);
        return next;
      });
    },
    [persistNotes],
  );

  // Pasang / lepas tanggal kalender pada catatan (date = "YYYY-MM-DD" atau null)
  const onNoteDate = useCallback(
    (id, date) => {
      setNotes((list) => {
        const next = list.map((n) =>
          n.id === id
            ? { ...n, date: date || undefined, updatedAt: Date.now() }
            : n,
        );
        persistNotes(next);
        return next;
      });
    },
    [persistNotes],
  );

  // Klik tanggal di kalender: buka catatan tanggal itu (atau buat baru kalau belum ada),
  // lalu pindah ke slide Notes.
  const onOpenDate = useCallback(
    (date) => {
      const existing = live.current.notes
        .filter((n) => n.date === date)
        .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0];
      if (existing) {
        setActiveNoteId(existing.id);
      } else {
        const n = { id: uid(), text: "", date, updatedAt: Date.now() };
        const next = [n, ...live.current.notes];
        setNotes(next);
        persistNotes(next);
        setActiveNoteId(n.id);
      }
      setSlideId("notes");
    },
    [persistNotes],
  );

  // Catatan kosong yang hanya "tanggal" (dibuat dari kalender tapi tidak diisi) dibuang
  // supaya daftar tidak penuh sampah.
  // `keepId`: catatan yang sedang dibuka tidak ikut dibuang (mis. saat hanya kehilangan fokus).
  const pruneEmptyDated = useCallback(
    (keepId) => {
      const list = live.current.notes;
      const keep = list.filter(
        (n) => n.id === keepId || !(n.date && !(n.text || "").trim()),
      );
      if (keep.length === list.length) return;
      const next = keep.length
        ? keep
        : [{ id: uid(), text: "", updatedAt: Date.now() }];
      setNotes(next);
      persistNotes(next);
      setActiveNoteId((cur) =>
        next.some((n) => n.id === cur) ? cur : next[0].id,
      );
    },
    [persistNotes],
  );

  const onNotesFocus = useCallback(
    (focused) => {
      window.island?.debug?.log(`onNotesFocus(${focused}) -> pinned`); // DEBUG
      setPinned(focused);
      if (!focused) {
        clearTimeout(saveTimer.current);
        window.island?.notes?.save(JSON.stringify(live.current.notes));
        pruneEmptyDated(live.current.activeNoteId);
      }
    },
    [pruneEmptyDated],
  );

  // Keluar dari slide Notes (atau notch menutup): bersihkan catatan tanggal yang kosong
  useEffect(() => {
    if (!(expanded && slideId === "notes")) pruneEmptyDated();
  }, [expanded, slideId, pruneEmptyDated]);

  const onTempAdd = useCallback((items) => {
    setTempItems((list) => [...items, ...list].slice(0, 20));
  }, []);
  const onTempRemove = useCallback(
    (id) => setTempItems((list) => list.filter((x) => x.id !== id)),
    [],
  );
  const onTempClear = useCallback(() => setTempItems([]), []);

  const onNotifDismiss = useCallback((id) => {
    window.island?.notifs?.command?.(`dismiss ${id}`);
    setNotifs((list) => list.filter((n) => n.id !== id));
  }, []);
  const onNotifClear = useCallback(() => {
    window.island?.notifs?.command?.("clear");
    setNotifs([]);
  }, []);
  const persistTodos = useCallback((list) => {
    window.island?.todos?.save?.(JSON.stringify(list));
  }, []);
  const onTodoAdd = useCallback(
    (text) => {
      setTodos((list) => {
        const next = [{ id: Date.now(), text, done: false }, ...list].slice(
          0,
          40,
        );
        persistTodos(next);
        return next;
      });
    },
    [persistTodos],
  );
  const onTodoToggle = useCallback(
    (id) => {
      setTodos((list) => {
        const next = list.map((t) =>
          t.id === id ? { ...t, done: !t.done } : t,
        );
        persistTodos(next);
        return next;
      });
    },
    [persistTodos],
  );
  const onTodoRemove = useCallback(
    (id) => {
      setTodos((list) => {
        const next = list.filter((t) => t.id !== id);
        persistTodos(next);
        return next;
      });
    },
    [persistTodos],
  );

  const onStageClick = () => {
    if (expanded && !pinned) {
      setExpanded(false);
      setPopup(false);
    }
  };

  return (
    <div className="stage" onClick={onStageClick}>
      {perf && <PerfMeter />}
      <div
        className={`open-hint ${hidden && !zone ? "show" : ""}`}
        onMouseEnter={NATIVE_CURSOR ? undefined : onZoneEnter}
        onMouseMove={NATIVE_CURSOR ? undefined : onZoneEnter}
        onMouseLeave={NATIVE_CURSOR ? undefined : onZoneLeave}
        title="Arahkan kursor ke sini untuk membuka"
      />
      {/* Zona atas lebih lebar: kursor ke atas → buka */}
      <div
        className="hotzone"
        onMouseEnter={NATIVE_CURSOR ? undefined : onZoneEnter}
        onMouseMove={NATIVE_CURSOR ? undefined : onZoneEnter}
        onMouseLeave={NATIVE_CURSOR ? undefined : onZoneLeave}
      />
      <Island
        expanded={expanded}
        hidden={hidden}
        slideId={slideId}
        onSlideId={setSlideId}
        compactKind={compactKind}
        tint={tint}
        nativeCursor={NATIVE_CURSOR}
        media={media}
        lyrics={lyrics}
        adPlaying={adPlaying}
        switching={switching}
        command={command}
        timer={timer}
        focus={focus}
        tempItems={tempItems}
        onTempAdd={onTempAdd}
        onTempRemove={onTempRemove}
        onTempClear={onTempClear}
        notes={notes}
        activeNoteId={activeNoteId}
        onNoteSelect={setActiveNoteId}
        onNoteChange={onNoteChange}
        onNoteNew={onNoteNew}
        onNoteDate={onNoteDate}
        onOpenDate={onOpenDate}
        onNoteDelete={onNoteDelete}
        onNoteFinish={onNoteFinish}
        onNoteReopen={onNoteReopen}
        onNotesFocus={onNotesFocus}
        notifs={notifs}
        notifMeta={notifMeta}
        onNotifDismiss={onNotifDismiss}
        onNotifClear={onNotifClear}
        todos={todos}
        onTodoAdd={onTodoAdd}
        onTodoToggle={onTodoToggle}
        onTodoRemove={onTodoRemove}
        settings={settings}
        onSettings={onSettings}
        onHover={onIslandHover}
        onExpand={() => {
          setExpanded(true);
          setHidden(false);
          setPopup(false);
        }}
        onCollapse={() => {
          setExpanded(false);
          setPopup(false);
        }}
      />
    </div>
  );
}
