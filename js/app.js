/* ===========================================================
   Deteksi Rambu Lalu Lintas - app.js
   Engine bawaan: analisis warna HSV di area ROI (client-side).
   Engine opsional: Google Teachable Machine (lihat PART 4).
   =========================================================== */
(() => {
  "use strict";

  /* ---------- Konfigurasi (ubah di sini untuk menyetel) ---------- */
  const CFG = {
    engine: "tm", //tm 'color' | 'tm'
    tmModelUrl: "./model/", // folder berisi model.json + metadata.json (engine 'tm')
    targetFps: 20, // batas pemrosesan; 15-30 aman untuk HP
    roiRatio: 0.62, // harus sama dengan 62cqmin di style.css
    enterFrames: 3, // frame berturut-turut sebelum rambu dianggap terdeteksi
    exitFrames: 8, // frame berturut-turut sebelum dianggap hilang
    speakCooldownMs: 6000, // jeda minimum mengulang suara untuk kelas yang sama
    historyMax: 30,
    video: { width: 1280, height: 720 },
  };

  const KEYS = ["larangan", "peringatan", "perintah", "petunjuk"];

  const INFO = {
    none: {
      badge: "Menunggu",
      title: "Tidak terdeteksi",
      desc: "Arahkan kamera ke rambu di dalam kotak",
    },
    larangan: {
      badge: "Larangan",
      title: "Rambu larangan",
      desc: "Menyatakan perbuatan yang dilarang dilakukan oleh pengguna jalan.",
    },
    peringatan: {
      badge: "Peringatan",
      title: "Rambu peringatan",
      desc: "Memberi peringatan kemungkinan ada bahaya di jalan atau tempat berbahaya.",
    },
    perintah: {
      badge: "Perintah",
      title: "Rambu perintah",
      desc: "Menyatakan perintah yang wajib dilakukan oleh pengguna jalan.",
    },
    petunjuk: {
      badge: "Petunjuk",
      title: "Rambu petunjuk",
      desc: "Memberi panduan arah, jurusan, kota, atau fasilitas umum.",
    },
  };

  /* Ikon garis (gaya lucide). Ukuran dan stroke diatur di style.css */
  const svg = (inner) =>
    `<svg viewBox="0 0 24 24" aria-hidden="true">${inner}</svg>`;
  const ICONS = {
    none: svg(
      '<path d="M3 7V5a2 2 0 0 1 2-2h2"/><path d="M17 3h2a2 2 0 0 1 2 2v2"/><path d="M21 17v2a2 2 0 0 1-2 2h-2"/><path d="M7 21H5a2 2 0 0 1-2-2v-2"/><path d="M7 12h10"/>',
    ),
    larangan: svg(
      '<circle cx="12" cy="12" r="10"/><path d="m4.9 4.9 14.2 14.2"/>',
    ),
    peringatan: svg(
      '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
    ),
    perintah: svg(
      '<circle cx="12" cy="12" r="10"/><path d="m16 12-4-4-4 4"/><path d="M12 16V8"/>',
    ),
    petunjuk: svg(
      '<path d="M12 13v8"/><path d="M12 3v3"/><path d="M18 6a2 2 0 0 1 1.387.56l2.307 2.22a1 1 0 0 1 0 1.44l-2.307 2.22A2 2 0 0 1 18 13H6a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2z"/>',
    ),
  };

  /* ---------- Elemen DOM ---------- */
  const IDS = [
    "video",
    "canvas",
    "cameraWrap",
    "liveChip",
    "fps",
    "btnToggle",
    "btnToggleIcon",
    "btnToggleLabel",
    "btnSwitch",
    "statusText",
    "errorBox",
    "resultCard",
    "badge",
    "resultIcon",
    "resultTitle",
    "resultDesc",
    "confValue",
    "barFill",
    "scores",
    "historyList",
    "btnClearHistory",
    "soundToggle",
  ];
  const el = {};
  const missing = [];
  IDS.forEach((id) => {
    const node = document.getElementById(id);
    if (node) el[id] = node;
    else missing.push(id);
  });
  if (missing.length) {
    console.error(
      "app.js: elemen berikut tidak ditemukan di index.html ->",
      missing.join(", "),
    );
    return;
  }
  const scoreRows = {};
  el.scores.querySelectorAll("li[data-class]").forEach((li) => {
    scoreRows[li.dataset.class] = li;
  });

  const ctx = el.canvas.getContext("2d", { willReadFrequently: true });

  /* ---------- Engine 1: warna HSV ---------- */
  const HUE_RULES = [
    {
      key: "larangan",
      minS: 0.55,
      minV: 0.3,
      test: (h) => h >= 345 || h <= 14,
    },
    {
      key: "peringatan",
      minS: 0.55,
      minV: 0.55,
      test: (h) => h >= 40 && h <= 66,
    },
    {
      key: "petunjuk",
      minS: 0.4,
      minV: 0.25,
      test: (h) => h >= 90 && h <= 165,
    },
    {
      key: "perintah",
      minS: 0.5,
      minV: 0.3,
      test: (h) => h >= 200 && h <= 255,
    },
  ];

  const colorEngine = {
    size: 64,
    params: {
      ema: 0.4, // kehalusan antar-frame (0-1, makin besar makin responsif)
      enterConf: 0.35, // keyakinan minimum untuk mulai terdeteksi
      exitConf: 0.25, // di bawah ini rambu dianggap hilang (hysteresis)
      rivalPenalty: 0.5, // keyakinan dikurangi sebagian skor kelas pesaing
      fullRatio: {
        larangan: 0.2,
        peringatan: 0.28,
        perintah: 0.32,
        petunjuk: 0.32,
      },
      whiteMinRatio: 0.05, // merah + putih -> bonus untuk larangan
      whiteBonus: 1.15,
    },
    async init() {},
    analyze(context, size) {
      const d = context.getImageData(0, 0, size, size).data;
      const total = size * size;
      const counts = { larangan: 0, peringatan: 0, perintah: 0, petunjuk: 0 };
      let white = 0;

      for (let i = 0; i < d.length; i += 4) {
        const r = d[i],
          g = d[i + 1],
          b = d[i + 2];
        const max = Math.max(r, g, b);
        const min = Math.min(r, g, b);
        const v = max / 255;
        if (v < 0.2) continue; // terlalu gelap
        const delta = max - min;
        const s = delta / max;
        if (s < 0.15) {
          if (v > 0.8) white++;
          continue;
        } // putih / abu-abu

        let h;
        if (max === r) h = ((g - b) / delta) % 6;
        else if (max === g) h = (b - r) / delta + 2;
        else h = (r - g) / delta + 4;
        h *= 60;
        if (h < 0) h += 360;

        for (const rule of HUE_RULES) {
          if (s >= rule.minS && v >= rule.minV && rule.test(h)) {
            counts[rule.key]++;
            break;
          }
        }
      }

      const P = this.params;
      const scores = {};
      KEYS.forEach((k) => {
        scores[k] = Math.min(1, counts[k] / total / P.fullRatio[k]);
      });
      if (scores.larangan > 0 && white / total >= P.whiteMinRatio) {
        scores.larangan = Math.min(1, scores.larangan * P.whiteBonus);
      }
      return scores;
    },
  };

  /* ---------- Engine 2: Teachable Machine (opsional) ---------- */
  const tmEngine = {
    size: 224,
    model: null,
    params: { ema: 0.5, enterConf: 0.8, exitConf: 0.6, rivalPenalty: 0 },
    async init() {
      if (this.model) return;
      if (!window.tmImage)
        throw new Error("Library Teachable Machine belum dimuat di index.html");
      const base = CFG.tmModelUrl.endsWith("/")
        ? CFG.tmModelUrl
        : CFG.tmModelUrl + "/";
      this.model = await window.tmImage.load(
        base + "model.json",
        base + "metadata.json",
      );
    },
    async analyze(context, size) {
      const preds = await this.model.predict(el.canvas);
      const scores = { larangan: 0, peringatan: 0, perintah: 0, petunjuk: 0 };
      preds.forEach((p) => {
        const k = String(p.className).trim().toLowerCase();
        if (k in scores) scores[k] = p.probability; // kelas lain (mis. "latar") diabaikan
      });
      return scores;
    },
  };

  const engine = CFG.engine === "tm" ? tmEngine : colorEngine;
  el.canvas.width = engine.size;
  el.canvas.height = engine.size;

  /* ---------- State ---------- */
  const state = {
    running: false,
    busy: false, // kamera sedang dibuka / diganti
    processing: false, // satu frame sedang dianalisis
    facing: "environment",
    stream: null,
    deviceId: null,
    raf: 0,
    lastRun: 0,
    fpsCount: 0,
    fpsStart: 0,
    current: "none",
    pending: null,
    pendingCount: 0,
    entry: null, // item riwayat yang sedang aktif
  };
  const smooth = { larangan: 0, peringatan: 0, perintah: 0, petunjuk: 0 };
  const view = { w: el.cameraWrap.clientWidth, h: el.cameraWrap.clientHeight };

  if ("ResizeObserver" in window) {
    new ResizeObserver(() => {
      view.w = el.cameraWrap.clientWidth;
      view.h = el.cameraWrap.clientHeight;
    }).observe(el.cameraWrap);
  }

  /* ---------- Util UI ---------- */
  const cache = new Map();
  function setText(node, text) {
    if (cache.get(node) !== text) {
      node.textContent = text;
      cache.set(node, text);
    }
  }
  const setStatus = (t) => setText(el.statusText, t);
  const clamp01 = (n) => Math.max(0, Math.min(1, n));
  const pad = (n) => String(n).padStart(2, "0");
  function clock() {
    const d = new Date();
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  function showError(msg) {
    el.errorBox.textContent = msg;
    el.errorBox.hidden = false;
  }
  function hideError() {
    el.errorBox.hidden = true;
    el.errorBox.textContent = "";
  }

  function errorMessage(err) {
    switch (err && err.name) {
      case "NotAllowedError":
      case "SecurityError":
        return "Izin kamera ditolak. Aktifkan izin kamera di pengaturan browser, lalu coba lagi.";
      case "NotFoundError":
      case "DevicesNotFoundError":
        return "Kamera tidak ditemukan di perangkat ini.";
      case "NotReadableError":
      case "TrackStartError":
        return "Kamera sedang dipakai aplikasi lain. Tutup aplikasi tersebut lalu coba lagi.";
      case "OverconstrainedError":
        return "Kamera dengan pengaturan ini tidak tersedia.";
      default:
        return (
          "Gagal membuka kamera: " +
          ((err && err.message) || "kesalahan tidak diketahui")
        );
    }
  }

  function setControls() {
    el.btnToggle.disabled = state.busy;
    el.btnSwitch.disabled = state.busy || !state.running;
    el.btnToggle.classList.toggle("is-running", state.running);
    el.btnToggleLabel.textContent = state.running
      ? "Berhenti kamera"
      : "Mulai kamera";
    el.btnToggleIcon.textContent = state.running ? "\u25A0" : "\u25BA";
    el.cameraWrap.classList.toggle("active", state.running);
    el.liveChip.hidden = !state.running;
    el.fps.parentElement.hidden = !state.running;
  }

  function renderResult(cls) {
    const info = INFO[cls];
    el.resultCard.dataset.class = cls;
    setText(el.badge, info.badge);
    setText(el.resultTitle, info.title);
    setText(el.resultDesc, info.desc);
    if (cache.get(el.resultIcon) !== cls) {
      el.resultIcon.innerHTML = ICONS[cls];
      cache.set(el.resultIcon, cls);
    }
    KEYS.forEach((k) => {
      if (scoreRows[k]) scoreRows[k].classList.toggle("active", k === cls);
    });
  }

  function renderMeter(conf) {
    const pct = Math.round(conf * 100);
    setText(el.confValue, pct + "%");
    const w = pct + "%";
    if (el.barFill.style.width !== w) el.barFill.style.width = w;
  }

  function renderScores() {
    KEYS.forEach((k) => {
      const row = scoreRows[k];
      if (row)
        setText(row.querySelector(".val"), Math.round(smooth[k] * 100) + "%");
    });
  }

  /* ---------- Riwayat ---------- */
  function renderEmptyHistory() {
    el.historyList.innerHTML = "";
    const li = document.createElement("li");
    li.className = "history-empty";
    li.textContent = "Belum ada deteksi";
    el.historyList.appendChild(li);
  }

  function addHistory(cls, conf) {
    const empty = el.historyList.querySelector(".history-empty");
    if (empty) empty.remove();

    const li = document.createElement("li");
    li.className = "h-" + cls;
    const name = document.createElement("span");
    name.className = "h-name";
    name.textContent = INFO[cls].badge;
    const confEl = document.createElement("span");
    confEl.className = "h-conf";
    confEl.textContent = Math.round(conf * 100) + "%";
    const time = document.createElement("span");
    time.className = "h-time";
    time.textContent = clock();
    li.append(name, confEl, time);

    el.historyList.prepend(li);
    while (el.historyList.children.length > CFG.historyMax)
      el.historyList.lastElementChild.remove();
    state.entry = { confEl, conf };
  }

  /* ---------- Suara (Text-to-Speech Bahasa Indonesia) ---------- */
  const synth = "speechSynthesis" in window ? window.speechSynthesis : null;
  let idVoice = null;
  const lastSpoken = {};

  function loadVoices() {
    idVoice =
      synth.getVoices().find((v) => /^id([-_]|$)/i.test(v.lang)) || null;
  }
  if (synth) {
    loadVoices();
    if (synth.addEventListener)
      synth.addEventListener("voiceschanged", loadVoices);
  } else {
    el.soundToggle.checked = false;
    el.soundToggle.disabled = true;
    el.soundToggle.title = "Browser ini tidak mendukung suara";
  }

  try {
    const saved = localStorage.getItem("rambu.sound");
    if (saved !== null && synth) el.soundToggle.checked = saved === "1";
  } catch (e) {
    /* penyimpanan tidak tersedia */
  }

  function speak(text) {
    if (!synth) return;
    synth.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.lang = "id-ID";
    if (idVoice) u.voice = idVoice;
    synth.speak(u);
  }

  function maybeSpeak(cls) {
    if (!el.soundToggle.checked || !synth) return;
    const now = performance.now();
    if (lastSpoken[cls] && now - lastSpoken[cls] < CFG.speakCooldownMs) return;
    lastSpoken[cls] = now;
    speak(INFO[cls].title + ". " + INFO[cls].desc);
  }

  el.soundToggle.addEventListener("change", () => {
    try {
      localStorage.setItem("rambu.sound", el.soundToggle.checked ? "1" : "0");
    } catch (e) {
      /* abaikan */
    }
    if (el.soundToggle.checked)
      speak("Suara aktif"); // juga membuka kunci audio di iOS
    else if (synth) synth.cancel();
  });

  /* ---------- Kamera ---------- */
  function openStream(facing, exact) {
    return navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        facingMode: exact ? { exact: facing } : { ideal: facing },
        width: { ideal: CFG.video.width },
        height: { ideal: CFG.video.height },
      },
    });
  }

  function stopStream() {
    if (state.stream) state.stream.getTracks().forEach((t) => t.stop());
    state.stream = null;
    el.video.srcObject = null;
  }

  function resetDetection() {
    KEYS.forEach((k) => {
      smooth[k] = 0;
    });
    state.current = "none";
    state.pending = null;
    state.pendingCount = 0;
    state.entry = null;
    renderResult("none");
    renderMeter(0);
    renderScores();
  }

  async function startCamera(facing, opts) {
    const exact = !!(opts && opts.exact);
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      const insecure =
        location.protocol === "http:" &&
        !/^(localhost|127\.0\.0\.1)$/.test(location.hostname);
      showError(
        insecure
          ? "Akses kamera memerlukan HTTPS. Buka situs ini lewat alamat https:// atau localhost."
          : "Browser ini tidak mendukung akses kamera.",
      );
      return;
    }

    const prevDevice = state.deviceId;
    state.busy = true;
    setControls();
    hideError();
    setStatus("Meminta izin kamera");
    cancelAnimationFrame(state.raf);
    state.running = false;
    stopStream();

    try {
      let stream;
      try {
        stream = await openStream(facing, exact);
      } catch (err) {
        if (
          exact &&
          (err.name === "OverconstrainedError" || err.name === "NotFoundError")
        ) {
          stream = await openStream(facing, false);
        } else {
          throw err;
        }
      }

      state.stream = stream;
      el.video.srcObject = stream;
      try {
        await el.video.play();
      } catch (e) {
        if (e.name !== "AbortError") throw e;
      }

      const track = stream.getVideoTracks()[0];
      const settings = track.getSettings ? track.getSettings() : {};
      state.facing = settings.facingMode || facing;
      state.deviceId = settings.deviceId || null;
      el.video.classList.toggle(
        "mirrored",
        settings.facingMode ? settings.facingMode === "user" : true,
      );

      if (CFG.engine === "tm") {
        setStatus("Memuat model");
        await engine.init();
      }

      resetDetection();
      state.running = true;
      state.fpsCount = 0;
      state.fpsStart = performance.now();
      state.lastRun = 0;
      state.raf = requestAnimationFrame(tick);

      const sameDevice =
        exact && prevDevice && state.deviceId && prevDevice === state.deviceId;
      const camName = settings.facingMode
        ? settings.facingMode === "environment"
          ? "Kamera belakang"
          : "Kamera depan"
        : "Webcam";
      setStatus(
        "Memindai \u00B7 " +
          camName +
          (sameDevice ? " \u00B7 hanya satu kamera" : ""),
      );
    } catch (err) {
      console.error(err);
      stopStream();
      state.running = false;
      showError(errorMessage(err));
      setStatus("Kamera mati");
    } finally {
      state.busy = false;
      setControls();
    }
  }

  function stopCamera() {
    cancelAnimationFrame(state.raf);
    state.running = false;
    stopStream();
    if (synth) synth.cancel();
    resetDetection();
    setText(el.fps, "0 fps");
    setStatus("Kamera mati");
    setControls();
  }

  /* ---------- Loop deteksi ---------- */
  function captureROI() {
    const vw = el.video.videoWidth;
    const vh = el.video.videoHeight;
    if (!vw || !vh || el.video.readyState < 2 || !view.w || !view.h)
      return false;

    // video tampil dengan object-fit: cover, ROI persegi di tengah layar
    const cover = Math.max(view.w / vw, view.h / vh);
    const roiPx = CFG.roiRatio * Math.min(view.w, view.h);
    const src = Math.min(roiPx / cover, vw, vh);
    ctx.drawImage(
      el.video,
      (vw - src) / 2,
      (vh - src) / 2,
      src,
      src,
      0,
      0,
      engine.size,
      engine.size,
    );
    return true;
  }

  function tick(now) {
    if (!state.running) return;
    state.raf = requestAnimationFrame(tick);
    if (state.processing || document.hidden) return;
    if (now - state.lastRun < 1000 / CFG.targetFps - 2) return;
    state.lastRun = now;
    step(now);
  }

  async function step(now) {
    state.processing = true;
    try {
      if (!captureROI()) return;
      const raw = await engine.analyze(ctx, engine.size);
      if (!state.running) return;

      const P = engine.params;
      KEYS.forEach((k) => {
        smooth[k] += P.ema * (raw[k] - smooth[k]);
      });

      const confOf = (k) => {
        let rival = 0;
        KEYS.forEach((o) => {
          if (o !== k && smooth[o] > rival) rival = smooth[o];
        });
        return clamp01(smooth[k] - P.rivalPenalty * rival);
      };

      let best = null;
      let bestConf = 0;
      KEYS.forEach((k) => {
        const c = confOf(k);
        if (c > bestConf) {
          bestConf = c;
          best = k;
        }
      });

      // hysteresis: ambang masuk lebih tinggi dari ambang keluar
      let target = "none";
      if (best) {
        const thr = state.current === best ? P.exitConf : P.enterConf;
        if (bestConf >= thr) target = best;
      }

      if (target === state.current) {
        state.pending = null;
        state.pendingCount = 0;
      } else {
        if (target === state.pending) state.pendingCount++;
        else {
          state.pending = target;
          state.pendingCount = 1;
        }
        const need = target === "none" ? CFG.exitFrames : CFG.enterFrames;
        if (state.pendingCount >= need) {
          state.current = target;
          state.pending = null;
          state.pendingCount = 0;
          state.entry = null;
          renderResult(target);
          if (target !== "none") {
            addHistory(target, bestConf);
            maybeSpeak(target);
          }
        }
      }

      const shown = state.current === "none" ? 0 : confOf(state.current);
      renderMeter(shown);
      renderScores();

      if (state.entry && shown > state.entry.conf + 0.02) {
        state.entry.conf = shown;
        state.entry.confEl.textContent = Math.round(shown * 100) + "%";
      }

      state.fpsCount++;
      const elapsed = now - state.fpsStart;
      if (elapsed >= 1000) {
        setText(el.fps, Math.round((state.fpsCount * 1000) / elapsed) + " fps");
        state.fpsCount = 0;
        state.fpsStart = now;
      }
    } catch (err) {
      console.error(err);
    } finally {
      state.processing = false;
    }
  }

  /* ---------- Event ---------- */
  el.btnToggle.addEventListener("click", () => {
    if (state.running) stopCamera();
    else startCamera(state.facing);
  });

  el.btnSwitch.addEventListener("click", () => {
    startCamera(state.facing === "environment" ? "user" : "environment", {
      exact: true,
    });
  });

  el.btnClearHistory.addEventListener("click", () => {
    state.entry = null;
    renderEmptyHistory();
  });

  window.addEventListener("pagehide", stopStream);

  /* ---------- Inisialisasi ---------- */
  renderResult("none");
  renderMeter(0);
  renderScores();
  renderEmptyHistory();
  setText(el.fps, "0 fps");
  setStatus("Kamera mati");
  setControls();
})();
