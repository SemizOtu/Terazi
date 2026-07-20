/* =========================================================================
   TeraziPro — Terazi Veri Toplama ve Tartım Sistemi
   Web Serial ile teraziden canlı okuma, tartım kaydı, tolerans kontrolü,
   parça sayımı, Excel içe/dışa aktarma. Tüm veriler tarayıcıda saklanır.
   ========================================================================= */
"use strict";

const $ = (id) => document.getElementById(id);
const LS_KEYS = { settings: "terazi.settings", products: "terazi.products", records: "terazi.records", form: "terazi.form" };

/* ------------------------------------------------------------------ *
 *  Ayarlar ve kalıcı durum
 * ------------------------------------------------------------------ */
const DEFAULT_SETTINGS = {
  baud: 9600, dataBits: 8, parity: "none", stopBits: 1, flow: "none",
  readMode: "continuous", pollCmd: "P", pollCustom: "", pollInterval: 500, cmdEol: "\r\n",
  decimalSep: "auto", customRegex: "",
  stableBand: 0.002, minWeight: 0.05, zeroBand: 0.02, decimals: "auto",
  beep: true, hwCmds: false, showRaw: false,
};

let settings = loadJSON(LS_KEYS.settings, { ...DEFAULT_SETTINGS });
let products = loadJSON(LS_KEYS.products, []);
let records  = loadJSON(LS_KEYS.records, []);

function loadJSON(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const val = JSON.parse(raw);
    return (Array.isArray(fallback) && !Array.isArray(val)) ? fallback :
           (typeof fallback === "object" && !Array.isArray(fallback)) ? { ...fallback, ...val } : val;
  } catch { return fallback; }
}
const saveSettings = () => localStorage.setItem(LS_KEYS.settings, JSON.stringify(settings));
const saveProducts = () => localStorage.setItem(LS_KEYS.products, JSON.stringify(products));
let saveRecTimer = null;
function saveRecords() {
  clearTimeout(saveRecTimer);
  saveRecTimer = setTimeout(() => localStorage.setItem(LS_KEYS.records, JSON.stringify(records)), 150);
}

/* ------------------------------------------------------------------ *
 *  Canlı ağırlık durumu
 * ------------------------------------------------------------------ */
const live = {
  gross: 0, unit: "kg", stableFlag: null, overload: false,
  tare: 0, lastDataTs: 0, connected: false, sim: false,
  history: [],           // sabitlik tespiti için son okumalar
  decimalsSeen: 3,       // teraziden gelen ondalık basamak sayısı
};
const netWeight = () => live.gross - live.tare;

/* ------------------------------------------------------------------ *
 *  Yardımcılar
 * ------------------------------------------------------------------ */
function toast(msg, kind = "") {
  const el = document.createElement("div");
  el.className = "toast " + kind;
  el.textContent = msg;
  $("toasts").appendChild(el);
  setTimeout(() => { el.style.opacity = "0"; el.style.transition = "opacity .3s"; }, 3200);
  setTimeout(() => el.remove(), 3600);
}

let audioCtx = null;
function beep(freq = 880, dur = 0.09, when = 0) {
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    const o = audioCtx.createOscillator(), g = audioCtx.createGain();
    o.frequency.value = freq; o.type = "sine";
    g.gain.setValueAtTime(0.0001, audioCtx.currentTime + when);
    g.gain.exponentialRampToValueAtTime(0.25, audioCtx.currentTime + when + 0.01);
    g.gain.exponentialRampToValueAtTime(0.0001, audioCtx.currentTime + when + dur);
    o.connect(g).connect(audioCtx.destination);
    o.start(audioCtx.currentTime + when); o.stop(audioCtx.currentTime + when + dur + 0.02);
  } catch { /* ses yoksa sorun değil */ }
}
const beepOk  = () => { beep(1180, 0.08); };
const beepErr = () => { beep(320, 0.16); beep(320, 0.16, 0.2); };

function fmt(val, decimals) {
  if (!isFinite(val)) return "—";
  const d = decimals != null ? decimals :
            (settings.decimals === "auto" ? live.decimalsSeen : parseInt(settings.decimals, 10));
  return val.toFixed(Math.min(Math.max(d, 0), 6));
}
const nowDate = (ts) => new Date(ts).toLocaleDateString("tr-TR");
const nowTime = (ts) => new Date(ts).toLocaleTimeString("tr-TR");
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

/* ------------------------------------------------------------------ *
 *  Protokol ayrıştırıcı
 *  Yaygın terazi çıktılarında sayı + birim + ST/US bayraklarını bulur.
 *  Örnekler: "ST,GS,+00123.45 kg" (A&D/CAS)  "S S     1.234 kg" (Mettler SICS)
 *            "+0012.345kg"  "US,NT,   -3.2 g"  "  123.45"  "W:1.234kg"
 * ------------------------------------------------------------------ */
function parseLine(rawLine) {
  const line = rawLine.trim();
  if (!line) return null;

  const upper = line.toUpperCase();
  let stable = null;
  if (/\bUS\b|\bSD\b|^S\s+D\b/.test(upper)) stable = false;
  else if (/\bST\b|^S\s+S\b/.test(upper)) stable = true;
  const overload = /\bOL\b|\bOVER\b|\^{3,}|-{4,}/.test(upper) && !/[0-9]/.test(upper.replace(/OL|OVER/g, ""));

  // özel regex tanımlıysa önce onu dene
  if (settings.customRegex) {
    try {
      const m = line.match(new RegExp(settings.customRegex));
      if (m && m[1] != null) {
        const v = parseNumber(m[1]);
        if (v != null) return { value: v, unit: findUnit(upper), stable, overload };
      }
    } catch { /* geçersiz regex — otomatiğe düş */ }
  }

  // otomatik: satırdaki ilk anlamlı sayıyı yakala
  const numRe = /([+-]\s*)?(\d{1,3}(?:[.,]\d{3})+[.,]\d+|\d+[.,]\d+|[.,]\d+|\d+)/g;
  let match, best = null;
  while ((match = numRe.exec(line)) !== null) {
    const cand = (match[1] || "") + match[2];
    const v = parseNumber(cand);
    if (v == null) continue;
    // ondalıklı sayı tam sayıya tercih edilir (sayaç/koddan ayırt etmek için)
    const hasDec = /[.,]\d/.test(match[2]);
    if (!best || (hasDec && !best.hasDec)) best = { v, hasDec, raw: match[2] };
    if (best.hasDec) break;
  }
  if (!best) return overload ? { value: NaN, unit: findUnit(upper), stable, overload: true } : null;

  const decPart = best.raw.match(/[.,](\d+)$/);
  return {
    value: best.v, unit: findUnit(upper), stable, overload,
    decimals: decPart ? decPart[1].length : 0,
  };
}

function parseNumber(s) {
  let t = String(s).replace(/\s+/g, "");
  const sep = settings.decimalSep;
  if (sep === ",") t = t.replace(/\./g, "").replace(",", ".");
  else if (sep === ".") t = t.replace(/,/g, "");
  else { // otomatik: son ayraç ondalıktır
    const lastComma = t.lastIndexOf(","), lastDot = t.lastIndexOf(".");
    if (lastComma > lastDot) t = t.replace(/\./g, "").replace(",", ".");
    else t = t.replace(/,/g, "");
  }
  const v = parseFloat(t);
  return isNaN(v) ? null : v;
}

function findUnit(upper) {
  const m = upper.match(/\b(KG|G|GR|T|TON|LB|OZ|CT|MG)\b|(KG|G)(?![A-Z])/);
  if (!m) return null;
  const u = (m[1] || m[2] || "").toUpperCase();
  return { KG: "kg", G: "g", GR: "g", MG: "mg", T: "t", TON: "t", LB: "lb", OZ: "oz", CT: "ct" }[u] || null;
}

/* ------------------------------------------------------------------ *
 *  Gelen veri işleme (seri porttan veya simülasyondan satır satır)
 * ------------------------------------------------------------------ */
function onScaleLine(line) {
  rawLog("← " + line);
  const p = parseLine(line);
  if (!p) return;
  live.lastDataTs = Date.now();

  if (p.overload && isNaN(p.value)) { live.overload = true; renderLive(); return; }
  live.overload = !!p.overload;
  live.gross = p.value;
  if (p.unit) live.unit = p.unit;
  if (p.decimals != null && p.decimals > 0) live.decimalsSeen = p.decimals;
  live.stableFlag = p.stable;

  // sabitlik tespiti için geçmiş tut
  live.history.push({ v: p.value, t: live.lastDataTs });
  if (live.history.length > 12) live.history.shift();

  onWeightUpdate();
}

function isStable() {
  if (live.stableFlag != null) return live.stableFlag;
  // bayrak yoksa: son ~1.2 sn içindeki okumaların bandı
  const cutoff = Date.now() - 1200;
  const recent = live.history.filter((h) => h.t >= cutoff);
  if (recent.length < 4) return false;
  const vals = recent.map((h) => h.v);
  return (Math.max(...vals) - Math.min(...vals)) <= (parseFloat(settings.stableBand) || 0.002);
}

/* ------------------------------------------------------------------ *
 *  Web Serial bağlantısı
 * ------------------------------------------------------------------ */
const serial = {
  port: null, reader: null, keepReading: false, pollTimer: null, writer: null,

  supported: () => "serial" in navigator,

  async connect() {
    if (!this.supported()) { toast("Bu tarayıcı Web Serial desteklemiyor. Chrome/Edge kullanın.", "err"); return; }
    try {
      this.port = await navigator.serial.requestPort();
      await this.port.open({
        baudRate: +settings.baud, dataBits: +settings.dataBits,
        parity: settings.parity, stopBits: +settings.stopBits,
        flowControl: settings.flow === "hardware" ? "hardware" : "none",
        bufferSize: 4096,
      });
      this.keepReading = true;
      live.connected = true;
      sim.stop();
      updateConnUi();
      toast("Terazi bağlandı (" + settings.baud + " baud)", "ok");
      rawLog("● Port açıldı: " + settings.baud + "," + settings.dataBits + "," + settings.parity + "," + settings.stopBits);
      this.readLoop();
      this.startPolling();
    } catch (e) {
      if (e && e.name === "NotFoundError") return; // kullanıcı port seçmedi
      toast("Bağlantı hatası: " + (e.message || e), "err");
      rawLog("✖ Hata: " + (e.message || e));
      await this.disconnect(true);
    }
  },

  async readLoop() {
    const decoder = new TextDecoder("ascii", { fatal: false });
    let buffer = "";
    let flushTimer = null;
    while (this.port && this.port.readable && this.keepReading) {
      this.reader = this.port.readable.getReader();
      try {
        for (;;) {
          const { value, done } = await this.reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          // satırlara böl (CR, LF veya CRLF)
          let idx;
          while ((idx = buffer.search(/[\r\n]/)) >= 0) {
            const line = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 1).replace(/^[\r\n]/, "");
            if (line.trim()) onScaleLine(line);
          }
          // sonlandırıcı göndermeyen teraziler: 200 ms sessizlikte tamponu işle
          clearTimeout(flushTimer);
          if (buffer.trim()) {
            flushTimer = setTimeout(() => {
              if (buffer.trim()) { onScaleLine(buffer); buffer = ""; }
            }, 200);
          }
          if (buffer.length > 4096) buffer = buffer.slice(-1024); // taşma koruması
        }
      } catch (e) {
        rawLog("✖ Okuma hatası: " + (e.message || e));
      } finally {
        try { this.reader.releaseLock(); } catch {}
      }
    }
    clearTimeout(flushTimer);
    if (live.connected) { await this.disconnect(); toast("Terazi bağlantısı koptu", "warn"); }
  },

  async send(text) {
    if (!this.port || !this.port.writable) return false;
    try {
      const w = this.port.writable.getWriter();
      await w.write(new TextEncoder().encode(text + eolChars()));
      w.releaseLock();
      rawLog("→ " + text);
      return true;
    } catch (e) { rawLog("✖ Gönderme hatası: " + (e.message || e)); return false; }
  },

  startPolling() {
    this.stopPolling();
    if (settings.readMode !== "poll") return;
    const cmd = settings.pollCmd === "custom" ? settings.pollCustom : settings.pollCmd;
    if (!cmd) return;
    this.pollTimer = setInterval(() => this.send(cmd), Math.max(100, +settings.pollInterval || 500));
  },
  stopPolling() { clearInterval(this.pollTimer); this.pollTimer = null; },

  async disconnect(silent) {
    this.keepReading = false;
    this.stopPolling();
    try { if (this.reader) await this.reader.cancel(); } catch {}
    try { if (this.port) await this.port.close(); } catch {}
    this.port = null; this.reader = null;
    live.connected = false;
    updateConnUi();
    if (!silent) rawLog("● Port kapatıldı");
  },
};

function eolChars() {
  return settings.cmdEol === "\\r" || settings.cmdEol === "\r" ? "\r" :
         settings.cmdEol === "\\n" || settings.cmdEol === "\n" ? "\n" : "\r\n";
}

/* ------------------------------------------------------------------ *
 *  Simülasyon — gerçek terazi gibi ST/US bayraklı satırlar üretir
 * ------------------------------------------------------------------ */
const sim = {
  timer: null, phase: "idle", value: 0, target: 0, settle: 0,

  start() {
    if (this.timer) return;
    this.phase = "idle"; this.value = 0;
    this.timer = setInterval(() => this.tick(), 100);
    live.sim = true;
    updateConnUi();
    toast("Simülasyon başladı — sanal terazi veri gönderiyor", "ok");
  },
  stop() {
    if (!this.timer) return;
    clearInterval(this.timer); this.timer = null;
    live.sim = false;
    updateConnUi();
  },
  toggle() { this.timer ? (this.stop(), toast("Simülasyon durdu")) : this.start(); },

  tick() {
    // durum makinesi: boş → yükleniyor → sabit → boşaltılıyor
    switch (this.phase) {
      case "idle":
        this.value = 0;
        if (Math.random() < 0.02) { this.target = +(0.2 + Math.random() * 4.8).toFixed(3); this.phase = "loading"; }
        break;
      case "loading":
        this.value += (this.target - this.value) * 0.25 + (Math.random() - 0.5) * 0.02;
        if (Math.abs(this.target - this.value) < 0.005) { this.phase = "stable"; this.settle = 30 + Math.floor(Math.random() * 40); }
        break;
      case "stable":
        this.value = this.target + (Math.random() - 0.5) * 0.001;
        if (--this.settle <= 0) this.phase = "unloading";
        break;
      case "unloading":
        this.value *= 0.55;
        if (this.value < 0.002) { this.value = 0; this.phase = "idle"; }
        break;
    }
    const stable = this.phase === "stable" || (this.phase === "idle" && Math.random() > 0.1);
    const line = (stable ? "ST" : "US") + ",GS,+" + String(Math.abs(this.value).toFixed(3)).padStart(8, "0") + " kg";
    onScaleLine(line);
  },
};

/* ------------------------------------------------------------------ *
 *  Ham veri konsolu
 * ------------------------------------------------------------------ */
const rawBuf = [];
function rawLog(line) {
  const t = new Date().toLocaleTimeString("tr-TR", { hour12: false });
  rawBuf.push("[" + t + "] " + line);
  if (rawBuf.length > 300) rawBuf.shift();
  if (settings.showRaw) {
    const el = $("rawConsole");
    el.textContent = rawBuf.join("\n");
    el.scrollTop = el.scrollHeight;
  }
}

/* ------------------------------------------------------------------ *
 *  Modlar: tartım / kontrol / sayım
 * ------------------------------------------------------------------ */
let activeTab = "tartim";
const activeMode = () => (activeTab === "kontrol" ? "kontrol" : activeTab === "sayim" ? "sayim" : "tartim");

function currentCheckParams() {
  const t = parseFloat($("inpTarget").value);
  const tm = parseFloat($("inpTolMinus").value) || 0;
  const tp = parseFloat($("inpTolPlus").value) || 0;
  if (!isFinite(t) || t <= 0) return null;
  return { target: t, min: t - tm, max: t + tp };
}
function checkStatus(net) {
  const p = currentCheckParams();
  if (!p) return null;
  return net < p.min ? "low" : net > p.max ? "high" : "ok";
}

/* otomatik kayıt durum makinesi: sıfıra inince kurulur, sabit + eşik üstünde tetiklenir */
let autoArmed = true;
let lastCheckResult = null;   // kontrol modunda bip tekrarını önle
let checkCounters = { ok: 0, low: 0, high: 0 };

function onWeightUpdate() {
  const net = netWeight();
  const stable = isStable();
  const zeroBand = parseFloat(settings.zeroBand) || 0.02;
  const minW = parseFloat(settings.minWeight) || 0.05;

  if (Math.abs(net) < zeroBand) { autoArmed = true; lastCheckResult = null; }

  // otomatik kayıt (tartım sekmesi)
  if ($("chkAutoCapture").checked && stable && autoArmed && net >= minW && activeMode() === "tartim") {
    autoArmed = false;
    captureRecord({ auto: true });
  }

  // kontrol modu: sabitlenince sonucu değerlendir
  if (activeMode() === "kontrol" && stable && net >= minW) {
    const st = checkStatus(net);
    if (st && st !== lastCheckResult) {
      lastCheckResult = st;
      checkCounters[st]++;
      renderCheckCounters();
      if ($("chkCheckBeep").checked) (st === "ok" ? beepOk : beepErr)();
      if ($("chkCheckAutoSave").checked) captureRecord({ auto: true });
    }
  }

  renderLive();
}

/* ------------------------------------------------------------------ *
 *  Kayıtlar
 * ------------------------------------------------------------------ */
function selectedProduct() {
  const code = $("selProduct").value;
  return products.find((p) => p.code === code) || null;
}

function captureRecord(opts = {}) {
  const manual = opts.manualValue != null;
  const net = manual ? opts.manualValue : netWeight();
  const gross = manual ? opts.manualValue : live.gross;
  if (!manual && !live.connected && !live.sim) { toast("Terazi bağlı değil — elle değer girebilirsiniz", "warn"); return; }
  if (!isFinite(net)) { toast("Geçerli ağırlık yok", "err"); return; }

  const prod = selectedProduct();
  const mode = activeMode();
  const status = mode === "kontrol" ? checkStatus(net) : (currentCheckParams() ? checkStatus(net) : null);
  const pieceW = parseFloat($("inpPieceWeight").value);
  const rec = {
    id: Date.now() + "-" + Math.random().toString(36).slice(2, 7),
    ts: Date.now(),
    mode,
    productCode: prod ? prod.code : "",
    productName: prod ? prod.name : "",
    lot: $("inpLot").value.trim(),
    operator: $("inpOperator").value.trim(),
    note: $("inpNote").value.trim() + (opts.auto ? (($("inpNote").value.trim() ? " " : "") + "[oto]") : ""),
    gross: +gross.toFixed(6), tare: manual ? 0 : +live.tare.toFixed(6), net: +net.toFixed(6),
    unit: live.unit,
    status: status || "",
    count: mode === "sayim" && pieceW > 0 ? Math.round(net / pieceW) : null,
  };
  records.push(rec);
  saveRecords();
  if (settings.beep) beepOk();
  renderRecent(); renderRecords(); renderSessionStats();
  toast("Kayıt eklendi: " + fmt(net) + " " + live.unit + (rec.count != null ? " (" + rec.count + " adet)" : ""), "ok");
  saveFormState();
}

function deleteRecord(id) {
  records = records.filter((r) => r.id !== id);
  saveRecords(); renderRecent(); renderRecords(); renderSessionStats();
}

/* ------------------------------------------------------------------ *
 *  Görselleştirme — canlı gösterge
 * ------------------------------------------------------------------ */
function renderLive() {
  const net = netWeight();
  const stable = isStable();
  const wv = $("weightValue");

  wv.textContent = live.overload ? "AŞIRI YÜK" : fmt(net);
  wv.classList.toggle("unstable", !stable && !live.overload);
  wv.classList.toggle("overload", live.overload);
  $("weightUnit").textContent = live.unit;
  $("netChip").textContent = live.tare > 0 ? "NET" : "BRÜT";
  $("netChip").classList.toggle("net", live.tare > 0);
  $("tareValue").textContent = fmt(live.tare);
  $("grossValue").textContent = fmt(live.gross);
  $("tareUnit").textContent = live.unit;
  $("grossUnit").textContent = live.unit;

  const sc = $("stableChip");
  if (!live.connected && !live.sim) {
    sc.className = "chip chip-dim"; $("stableText").textContent = "—";
  } else if (stable) {
    sc.className = "chip chip-on"; $("stableText").textContent = "SABİT";
  } else {
    sc.className = "chip chip-sim"; $("stableText").textContent = "ÖLÇÜYOR…";
  }

  const age = live.lastDataTs ? Date.now() - live.lastDataTs : Infinity;
  $("lastDataChip").textContent = !isFinite(age) ? "Veri yok" :
    age < 3000 ? "● Canlı veri" : "Son veri " + Math.round(age / 1000) + " sn önce";

  // kontrol göstergesi
  const p = currentCheckParams();
  const showCheck = activeMode() === "kontrol" && p;
  $("checkBanner").classList.toggle("hidden", !showCheck);
  if (showCheck) {
    const st = checkStatus(net) || "low";
    const banner = $("checkBanner");
    banner.classList.remove("ok", "low", "high");
    banner.classList.add(st);
    $("checkBannerText").textContent =
      st === "ok" ? "✔ UYGUN" : st === "low" ? "▼ DÜŞÜK — " + fmt(p.min - net) + " " + live.unit + " eksik"
                              : "▲ YÜKSEK — " + fmt(net - p.max) + " " + live.unit + " fazla";
    // ibre: [min-%20 aralık, max+%20 aralık] ölçeğinde
    const span = Math.max(p.max - p.min, 0.000001);
    const lo = p.min - span, hi = p.max + span;
    const pos = Math.min(1, Math.max(0, (net - lo) / (hi - lo)));
    $("checkNeedle").style.left = (pos * 100) + "%";
    $("checkZoneLow").style.width = "33.3%"; $("checkZoneOk").style.width = "33.4%"; $("checkZoneHigh").style.width = "33.3%";
    $("checkLblMin").textContent = fmt(p.min); $("checkLblTarget").textContent = fmt(p.target); $("checkLblMax").textContent = fmt(p.max);
  }

  // sayım göstergesi
  const pieceW = parseFloat($("inpPieceWeight").value);
  const showCount = activeMode() === "sayim";
  $("countBanner").classList.toggle("hidden", !showCount);
  if (showCount) {
    if (pieceW > 0) {
      const cnt = Math.round(net / pieceW);
      $("countValue").textContent = cnt.toLocaleString("tr-TR");
      $("countDetail").textContent = "birim: " + pieceW + " " + live.unit + " · net: " + fmt(net) + " " + live.unit;
    } else {
      $("countValue").textContent = "—";
      $("countDetail").textContent = "önce birim ağırlık girin veya referans alın";
    }
  }
}

function updateConnUi() {
  const chip = $("connChip");
  if (live.connected) {
    chip.className = "chip chip-on"; $("connChipText").textContent = "Bağlı · " + settings.baud + " baud";
    $("btnConnect").textContent = "⏏ Bağlantıyı Kes";
  } else if (live.sim) {
    chip.className = "chip chip-sim"; $("connChipText").textContent = "Simülasyon";
    $("btnConnect").textContent = "🔌 Teraziye Bağlan";
  } else {
    chip.className = "chip chip-off"; $("connChipText").textContent = "Bağlı değil";
    $("btnConnect").textContent = "🔌 Teraziye Bağlan";
  }
  $("btnSim").textContent = live.sim ? "⏹ Simülasyonu Durdur" : "▶ Simülasyon";
}

/* ------------------------------------------------------------------ *
 *  Tablolar
 * ------------------------------------------------------------------ */
const STATUS_TR = { ok: "UYGUN", low: "DÜŞÜK", high: "YÜKSEK", "": "—" };
const MODE_TR = { tartim: "Tartım", kontrol: "Kontrol", sayim: "Sayım" };

function statusBadge(st) {
  if (!st) return '<span class="badge badge-none">—</span>';
  return '<span class="badge badge-' + st + '">' + STATUS_TR[st] + "</span>";
}

function renderRecent() {
  const tbody = $("tblRecent").querySelector("tbody");
  const rows = records.slice(-8).reverse();
  tbody.innerHTML = rows.length ? rows.map((r) =>
    "<tr><td>" + nowTime(r.ts) + "</td><td>" + esc(r.productName || r.productCode || "—") +
    '</td><td class="num">' + fmt(r.net) + "</td><td>" + esc(r.unit) + "</td><td>" + statusBadge(r.status) + "</td></tr>"
  ).join("") : '<tr class="empty"><td colspan="5">Henüz tartım yok — teraziye bağlanın veya simülasyonu deneyin</td></tr>';
}

function renderSessionStats() {
  const today = new Date().setHours(0, 0, 0, 0);
  const todays = records.filter((r) => r.ts >= today);
  const sum = todays.reduce((a, r) => a + r.net, 0);
  $("sessionStats").innerHTML = "Bugün: <b>" + todays.length + "</b> tartım · Toplam <b>" +
    fmt(sum) + " " + (todays[0] ? todays[0].unit : live.unit) + "</b>";
}

function renderCheckCounters() {
  $("statOk").textContent = checkCounters.ok;
  $("statLow").textContent = checkCounters.low;
  $("statHigh").textContent = checkCounters.high;
}

/* --- kayıt filtreleme + istatistik + grafik --- */
function filteredRecords() {
  const from = $("fltFrom").value ? new Date($("fltFrom").value).setHours(0, 0, 0, 0) : -Infinity;
  const to = $("fltTo").value ? new Date($("fltTo").value).setHours(23, 59, 59, 999) : Infinity;
  const q = $("fltText").value.trim().toLowerCase();
  return records.filter((r) => {
    if (r.ts < from || r.ts > to) return false;
    if (q && !((r.productName || "") + " " + (r.productCode || "") + " " + (r.lot || "") + " " + (r.operator || "")).toLowerCase().includes(q)) return false;
    return true;
  });
}

function renderRecords() {
  const rows = filteredRecords();
  const tbody = $("tblRecords").querySelector("tbody");
  const shown = rows.slice(-500).reverse();
  tbody.innerHTML = shown.length ? shown.map((r) =>
    "<tr><td>" + nowDate(r.ts) + "</td><td>" + nowTime(r.ts) + "</td><td>" +
    esc(r.productName || r.productCode || "—") + "</td><td>" + esc(r.lot || "—") +
    '</td><td class="num">' + fmt(r.gross) + '</td><td class="num">' + fmt(r.tare) +
    '</td><td class="num"><b>' + fmt(r.net) + "</b></td><td>" + esc(r.unit) + "</td><td>" + statusBadge(r.status) +
    "</td><td>" + (MODE_TR[r.mode] || r.mode) + (r.count != null ? " (" + r.count + " ad.)" : "") +
    "</td><td>" + esc(r.operator || "—") + "</td><td>" + esc(r.note || "") +
    '</td><td><button class="row-del" data-del="' + r.id + '" title="Sil">✕</button></td></tr>'
  ).join("") : '<tr class="empty"><td colspan="13">Kayıt bulunamadı</td></tr>';

  // istatistikler
  const nets = rows.map((r) => r.net);
  const n = nets.length;
  const sum = nets.reduce((a, b) => a + b, 0);
  const avg = n ? sum / n : 0;
  const std = n > 1 ? Math.sqrt(nets.reduce((a, b) => a + (b - avg) ** 2, 0) / (n - 1)) : 0;
  $("stCount").textContent = n;
  $("stSum").textContent = fmt(sum);
  $("stAvg").textContent = n ? fmt(avg) : "0";
  $("stMin").textContent = n ? fmt(Math.min(...nets)) : "0";
  $("stMax").textContent = n ? fmt(Math.max(...nets)) : "0";
  $("stStd").textContent = n > 1 ? fmt(std, 4) : "0";

  drawChart(rows.slice(-120));
}

/* --- basit çizgi grafik (bağımlılıksız) --- */
function drawChart(rows) {
  const canvas = $("chart");
  const dpr = window.devicePixelRatio || 1;
  const wCss = canvas.clientWidth || canvas.parentElement.clientWidth || 600;
  const hCss = 160;
  canvas.width = wCss * dpr; canvas.height = hCss * dpr;
  const ctx = canvas.getContext("2d");
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, wCss, hCss);

  const padL = 46, padR = 10, padT = 12, padB = 18;
  const w = wCss - padL - padR, h = hCss - padT - padB;

  ctx.font = "11px system-ui";
  if (rows.length < 2) {
    ctx.fillStyle = "#93a0bd";
    ctx.fillText(rows.length === 0 ? "Grafik için kayıt gerekli" : "Grafik için en az 2 kayıt gerekli", padL, hCss / 2);
    return;
  }
  const nets = rows.map((r) => r.net);
  let min = Math.min(...nets), max = Math.max(...nets);
  if (min === max) { min -= 0.5; max += 0.5; }
  const range = max - min, pad = range * 0.12;
  min -= pad; max += pad;

  // ızgara + eksen etiketleri
  ctx.strokeStyle = "#1b2440"; ctx.fillStyle = "#93a0bd"; ctx.lineWidth = 1;
  for (let i = 0; i <= 4; i++) {
    const y = padT + (h * i) / 4;
    ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(padL + w, y); ctx.stroke();
    const val = max - ((max - min) * i) / 4;
    ctx.fillText(val.toFixed(2), 4, y + 4);
  }

  // ortalama çizgisi
  const avg = nets.reduce((a, b) => a + b, 0) / nets.length;
  const yAvg = padT + h * (1 - (avg - min) / (max - min));
  ctx.strokeStyle = "#f59e0b"; ctx.setLineDash([5, 4]);
  ctx.beginPath(); ctx.moveTo(padL, yAvg); ctx.lineTo(padL + w, yAvg); ctx.stroke();
  ctx.setLineDash([]);
  ctx.fillStyle = "#f59e0b"; ctx.fillText("ort " + avg.toFixed(2), padL + w - 70, yAvg - 4);

  // veri çizgisi
  const xAt = (i) => padL + (w * i) / (rows.length - 1);
  const yAt = (v) => padT + h * (1 - (v - min) / (max - min));
  ctx.strokeStyle = "#4f8cff"; ctx.lineWidth = 2;
  ctx.beginPath();
  rows.forEach((r, i) => { i === 0 ? ctx.moveTo(xAt(i), yAt(r.net)) : ctx.lineTo(xAt(i), yAt(r.net)); });
  ctx.stroke();

  // noktalar (durum rengiyle)
  rows.forEach((r, i) => {
    ctx.fillStyle = r.status === "ok" ? "#22c55e" : r.status === "low" ? "#f59e0b" : r.status === "high" ? "#ef4444" : "#4f8cff";
    ctx.beginPath(); ctx.arc(xAt(i), yAt(r.net), 3, 0, Math.PI * 2); ctx.fill();
  });
  ctx.fillStyle = "#93a0bd";
  ctx.fillText("son " + rows.length + " kayıt", padL, hCss - 4);
}

/* ------------------------------------------------------------------ *
 *  Ürünler
 * ------------------------------------------------------------------ */
function renderProducts() {
  const tbody = $("tblProducts").querySelector("tbody");
  tbody.innerHTML = products.length ? products.map((p, i) =>
    "<tr><td><b>" + esc(p.code) + "</b></td><td>" + esc(p.name) +
    '</td><td class="num">' + (p.target ?? "") + '</td><td class="num">' + (p.tolMinus ?? "") +
    '</td><td class="num">' + (p.tolPlus ?? "") + '</td><td class="num">' + (p.pieceWeight ?? "") +
    '</td><td class="num">' + (p.tare ?? "") + "</td><td>" + esc(p.unit || "") +
    '</td><td><button class="row-edit" data-edit="' + i + '">✎</button><button class="row-del" data-delp="' + i + '">✕</button></td></tr>'
  ).join("") : '<tr class="empty"><td colspan="9">Ürün yok — Excel\'den yükleyin veya elle ekleyin</td></tr>';

  const sel = $("selProduct");
  const cur = sel.value;
  sel.innerHTML = '<option value="">— Ürün seçilmedi —</option>' +
    products.map((p) => '<option value="' + esc(p.code) + '">' + esc(p.code + " · " + p.name) + "</option>").join("");
  if (products.some((p) => p.code === cur)) sel.value = cur;
}

function applyProductToModes(prod) {
  if (!prod) return;
  if (prod.target != null) $("inpTarget").value = prod.target;
  if (prod.tolMinus != null) $("inpTolMinus").value = prod.tolMinus;
  if (prod.tolPlus != null) $("inpTolPlus").value = prod.tolPlus;
  if (prod.pieceWeight != null) $("inpPieceWeight").value = prod.pieceWeight;
  if (prod.tare != null && prod.tare > 0) { live.tare = prod.tare; }
  renderLive();
}

/* --- Excel içe aktarma --- */
const HEADER_MAP = {
  code: ["kod", "urun kodu", "ürün kodu", "stok kodu", "code", "sku", "item code", "malzeme"],
  name: ["urun adi", "ürün adı", "ad", "urun", "ürün", "aciklama", "açıklama", "name", "product", "description", "item"],
  target: ["hedef", "hedef agirlik", "hedef ağırlık", "target", "nominal", "set"],
  tolMinus: ["tol-", "tol -", "tolerans-", "tolerans -", "alt tolerans", "tol min", "tolmin", "min tol", "tolerance-"],
  tolPlus: ["tol+", "tol +", "tolerans+", "tolerans +", "ust tolerans", "üst tolerans", "tol max", "tolmax", "max tol", "tolerance+"],
  pieceWeight: ["birim agirlik", "birim ağırlık", "adet agirligi", "adet ağırlığı", "parca agirligi", "parça ağırlığı", "piece weight", "unit weight", "apw"],
  tare: ["dara", "tare", "kap agirligi", "kap ağırlığı"],
  unit: ["birim", "unit", "olcu", "ölçü", "uom"],
};
const normHdr = (s) => String(s || "").toLowerCase().trim()
  .replace(/ı/g, "i").replace(/ğ/g, "g").replace(/ş/g, "s").replace(/ç/g, "c").replace(/ö/g, "o").replace(/ü/g, "u")
  .replace(/[()\[\]:.]/g, "").replace(/\s+/g, " ");

function importProductsFile(file) {
  const reader = new FileReader();
  reader.onload = (e) => {
    try {
      const wb = XLSX.read(e.target.result, { type: "array" });
      const ws = wb.Sheets[wb.SheetNames[0]];
      const aoa = XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: "" });
      if (!aoa.length) throw new Error("Dosya boş görünüyor");

      // başlık satırını bul (ilk 5 satırda tanınan başlık arayarak)
      let headerRow = -1, colMap = {};
      for (let r = 0; r < Math.min(5, aoa.length); r++) {
        const map = {};
        aoa[r].forEach((cell, c) => {
          const nh = normHdr(cell);
          if (!nh) return;
          for (const [field, names] of Object.entries(HEADER_MAP)) {
            if (map[field] == null && names.some((n) => normHdr(n) === nh)) map[field] = c;
          }
        });
        if (map.code != null || map.name != null) { headerRow = r; colMap = map; break; }
      }
      if (headerRow === -1) {
        // başlık yok: sütun sırası A..H varsay
        colMap = { code: 0, name: 1, target: 2, tolMinus: 3, tolPlus: 4, pieceWeight: 5, tare: 6, unit: 7 };
        headerRow = typeof aoa[0][0] === "string" && isNaN(parseFloat(aoa[0][2])) && normHdr(aoa[0][0]).length > 0 && isNaN(parseFloat(aoa[0][0])) ? 0 : -1;
      }

      const numOrNull = (v) => {
        if (v === "" || v == null) return null;
        const n = typeof v === "number" ? v : parseNumber(String(v));
        return n == null || isNaN(n) ? null : n;
      };

      let added = 0, updated = 0;
      for (let r = headerRow + 1; r < aoa.length; r++) {
        const row = aoa[r];
        const code = String(row[colMap.code] ?? "").trim();
        const name = String(row[colMap.name] ?? "").trim();
        if (!code && !name) continue;
        const prod = {
          code: code || "P" + (r + 1),
          name: name || code,
          target: numOrNull(row[colMap.target]),
          tolMinus: numOrNull(row[colMap.tolMinus]),
          tolPlus: numOrNull(row[colMap.tolPlus]),
          pieceWeight: numOrNull(row[colMap.pieceWeight]),
          tare: numOrNull(row[colMap.tare]),
          unit: String(row[colMap.unit] ?? "").trim() || "",
        };
        const idx = products.findIndex((p) => p.code === prod.code);
        if (idx >= 0) { products[idx] = prod; updated++; } else { products.push(prod); added++; }
      }
      saveProducts(); renderProducts();
      toast("Excel yüklendi: " + added + " yeni, " + updated + " güncellenen ürün", "ok");
    } catch (err) {
      toast("Excel okunamadı: " + (err.message || err), "err");
    }
  };
  reader.readAsArrayBuffer(file);
}

function exportProducts() {
  if (!products.length) { toast("Aktarılacak ürün yok", "warn"); return; }
  const aoa = [["Kod", "Ürün Adı", "Hedef", "Tol-", "Tol+", "Birim Ağırlık", "Dara", "Birim"]];
  products.forEach((p) => aoa.push([p.code, p.name, p.target, p.tolMinus, p.tolPlus, p.pieceWeight, p.tare, p.unit]));
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  ws["!cols"] = [{ wch: 12 }, { wch: 28 }, { wch: 10 }, { wch: 8 }, { wch: 8 }, { wch: 13 }, { wch: 8 }, { wch: 7 }];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "Ürünler");
  XLSX.writeFile(wb, "urunler-" + fileStamp() + ".xlsx");
}

/* --- kayıt dışa aktarma --- */
const fileStamp = () => {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + "-" + p(d.getHours()) + p(d.getMinutes());
};

function exportRecordsXlsx() {
  const rows = filteredRecords();
  if (!rows.length) { toast("Aktarılacak kayıt yok", "warn"); return; }
  const aoa = [["Tarih", "Saat", "Ürün Kodu", "Ürün Adı", "Lot", "Brüt", "Dara", "Net", "Birim", "Durum", "Mod", "Adet", "Operatör", "Not"]];
  rows.forEach((r) => aoa.push([
    nowDate(r.ts), nowTime(r.ts), r.productCode, r.productName, r.lot,
    r.gross, r.tare, r.net, r.unit, STATUS_TR[r.status] || "", MODE_TR[r.mode] || r.mode,
    r.count != null ? r.count : "", r.operator, r.note,
  ]));
  // özet sayfası
  const nets = rows.map((r) => r.net);
  const sum = nets.reduce((a, b) => a + b, 0), avg = sum / nets.length;
  const summary = [
    ["TeraziPro Tartım Raporu"], [],
    ["Oluşturma", new Date().toLocaleString("tr-TR")],
    ["Kayıt sayısı", rows.length],
    ["Toplam net", +sum.toFixed(6)],
    ["Ortalama", +avg.toFixed(6)],
    ["Minimum", Math.min(...nets)],
    ["Maksimum", Math.max(...nets)],
    ["Uygun", rows.filter((r) => r.status === "ok").length],
    ["Düşük", rows.filter((r) => r.status === "low").length],
    ["Yüksek", rows.filter((r) => r.status === "high").length],
  ];
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  ws["!cols"] = [{ wch: 11 }, { wch: 9 }, { wch: 12 }, { wch: 24 }, { wch: 14 }, { wch: 9 }, { wch: 9 }, { wch: 9 }, { wch: 6 }, { wch: 8 }, { wch: 8 }, { wch: 6 }, { wch: 12 }, { wch: 24 }];
  const ws2 = XLSX.utils.aoa_to_sheet(summary);
  ws2["!cols"] = [{ wch: 16 }, { wch: 22 }];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "Tartımlar");
  XLSX.utils.book_append_sheet(wb, ws2, "Özet");
  XLSX.writeFile(wb, "tartim-kayitlari-" + fileStamp() + ".xlsx");
  toast(rows.length + " kayıt Excel'e aktarıldı", "ok");
}

function exportRecordsCsv() {
  const rows = filteredRecords();
  if (!rows.length) { toast("Aktarılacak kayıt yok", "warn"); return; }
  const head = ["Tarih", "Saat", "Ürün Kodu", "Ürün Adı", "Lot", "Brüt", "Dara", "Net", "Birim", "Durum", "Mod", "Adet", "Operatör", "Not"];
  const lines = [head.join(";")];
  rows.forEach((r) => lines.push([
    nowDate(r.ts), nowTime(r.ts), r.productCode, r.productName, r.lot,
    String(r.gross).replace(".", ","), String(r.tare).replace(".", ","), String(r.net).replace(".", ","),
    r.unit, STATUS_TR[r.status] || "", MODE_TR[r.mode] || r.mode, r.count ?? "", r.operator, (r.note || "").replace(/;/g, ","),
  ].join(";")));
  const blob = new Blob(["﻿" + lines.join("\r\n")], { type: "text/csv;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "tartim-kayitlari-" + fileStamp() + ".csv";
  a.click();
  URL.revokeObjectURL(a.href);
}

/* ------------------------------------------------------------------ *
 *  Ürün düzenleme penceresi
 * ------------------------------------------------------------------ */
let editIndex = -1;
function openProductDialog(idx) {
  editIndex = idx;
  const p = idx >= 0 ? products[idx] : {};
  $("dlgProductTitle").textContent = idx >= 0 ? "Ürünü Düzenle" : "Yeni Ürün";
  $("prodCode").value = p.code || "";
  $("prodName").value = p.name || "";
  $("prodTarget").value = p.target ?? "";
  $("prodTolMinus").value = p.tolMinus ?? "";
  $("prodTolPlus").value = p.tolPlus ?? "";
  $("prodPiece").value = p.pieceWeight ?? "";
  $("prodTare").value = p.tare ?? "";
  $("prodUnit").value = p.unit || "";
  $("dlgProduct").showModal();
}

/* ------------------------------------------------------------------ *
 *  Form durumu (lot/operatör hatırlansın)
 * ------------------------------------------------------------------ */
function saveFormState() {
  localStorage.setItem(LS_KEYS.form, JSON.stringify({
    lot: $("inpLot").value, operator: $("inpOperator").value, product: $("selProduct").value,
  }));
}
function restoreFormState() {
  const f = loadJSON(LS_KEYS.form, {});
  if (f.lot) $("inpLot").value = f.lot;
  if (f.operator) $("inpOperator").value = f.operator;
  if (f.product) $("selProduct").value = f.product;
}

/* ------------------------------------------------------------------ *
 *  Ayarlar arayüzü
 * ------------------------------------------------------------------ */
const SETTING_BINDINGS = [
  ["setBaud", "baud", "int"], ["setDataBits", "dataBits", "int"], ["setParity", "parity", "str"],
  ["setStopBits", "stopBits", "int"], ["setFlow", "flow", "str"],
  ["setReadMode", "readMode", "str"], ["setPollCmd", "pollCmd", "str"], ["setPollCustom", "pollCustom", "str"],
  ["setPollInterval", "pollInterval", "int"], ["setCmdEol", "cmdEol", "str"],
  ["setDecimalSep", "decimalSep", "str"], ["setCustomRegex", "customRegex", "str"],
  ["setStableBand", "stableBand", "float"], ["setMinWeight", "minWeight", "float"],
  ["setZeroBand", "zeroBand", "float"], ["setDecimals", "decimals", "str"],
  ["setBeep", "beep", "bool"], ["setHwCmds", "hwCmds", "bool"], ["setShowRaw", "showRaw", "bool"],
];

function settingsToUi() {
  SETTING_BINDINGS.forEach(([id, key, type]) => {
    const el = $(id);
    if (type === "bool") el.checked = !!settings[key];
    else el.value = settings[key];
  });
  $("rawConsole").classList.toggle("hidden", !settings.showRaw);
}
function bindSettings() {
  SETTING_BINDINGS.forEach(([id, key, type]) => {
    $(id).addEventListener("change", (e) => {
      settings[key] = type === "bool" ? e.target.checked : type === "int" ? parseInt(e.target.value, 10) : type === "float" ? parseFloat(e.target.value) : e.target.value;
      saveSettings();
      if (key === "showRaw") {
        $("rawConsole").classList.toggle("hidden", !settings.showRaw);
        if (settings.showRaw) { $("rawConsole").textContent = rawBuf.join("\n"); }
      }
      if (["readMode", "pollCmd", "pollCustom", "pollInterval"].includes(key) && live.connected) serial.startPolling();
      if (["baud", "dataBits", "parity", "stopBits", "flow"].includes(key) && live.connected) {
        toast("Seri ayar değişti — yeniden bağlanınca geçerli olur", "warn");
      }
    });
  });
}

/* ------------------------------------------------------------------ *
 *  Olay bağlama
 * ------------------------------------------------------------------ */
function bindEvents() {
  // sekmeler
  $("tabsNav").addEventListener("click", (e) => {
    const btn = e.target.closest(".tab");
    if (!btn) return;
    activeTab = btn.dataset.tab;
    document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t === btn));
    document.querySelectorAll(".tab-page").forEach((p) => p.classList.toggle("active", p.id === "page-" + activeTab));
    $("modeChip").textContent = "Mod: " + (MODE_TR[activeMode()] || "Tartım");
    lastCheckResult = null;
    renderLive();
    if (activeTab === "kayitlar") renderRecords();
  });

  // bağlantı
  $("btnConnect").addEventListener("click", () => live.connected ? serial.disconnect().then(() => toast("Bağlantı kesildi")) : serial.connect());
  $("btnSim").addEventListener("click", () => sim.toggle());

  // gösterge düğmeleri
  $("btnTare").addEventListener("click", () => {
    live.tare = live.gross;
    if (settings.hwCmds && live.connected) serial.send("T");
    renderLive(); toast("Dara alındı: " + fmt(live.tare) + " " + live.unit);
  });
  $("btnClearTare").addEventListener("click", () => { live.tare = 0; renderLive(); toast("Dara temizlendi"); });
  $("btnZero").addEventListener("click", () => {
    if (live.connected) serial.send("Z");
    else { live.gross = 0; live.tare = 0; }
    renderLive(); toast("Sıfırlama komutu gönderildi");
  });
  $("btnCapture").addEventListener("click", () => captureRecord());
  $("btnManualCapture").addEventListener("click", () => {
    const v = parseFloat($("inpManualWeight").value);
    if (!isFinite(v)) { toast("Geçerli bir değer girin", "warn"); return; }
    captureRecord({ manualValue: v });
    $("inpManualWeight").value = "";
  });

  // klavye kısayolları
  document.addEventListener("keydown", (e) => {
    if (e.target.matches("input, select, textarea") || $("dlgProduct").open) return;
    if (e.code === "Space") { e.preventDefault(); captureRecord(); }
    else if (e.key === "t" || e.key === "T") $("btnTare").click();
    else if (e.key === "z" || e.key === "Z") $("btnZero").click();
  });

  // ürün seçimi
  $("selProduct").addEventListener("change", () => { applyProductToModes(selectedProduct()); saveFormState(); });
  ["inpLot", "inpOperator"].forEach((id) => $(id).addEventListener("change", saveFormState));

  // kontrol/sayım girişleri canlı göstergeyi etkiler
  ["inpTarget", "inpTolMinus", "inpTolPlus", "inpPieceWeight"].forEach((id) =>
    $(id).addEventListener("input", () => { lastCheckResult = null; renderLive(); }));

  // referans al
  $("btnTakeRef").addEventListener("click", () => {
    const n = parseInt($("inpRefCount").value, 10);
    const net = netWeight();
    if (!(n > 0)) { toast("Geçerli referans adedi girin", "warn"); return; }
    if (!(net > 0)) { toast("Kefede ağırlık yok", "warn"); return; }
    if (!isStable()) { toast("Ağırlık sabit değil — bekleyin", "warn"); return; }
    const pw = net / n;
    $("inpPieceWeight").value = pw.toFixed(6);
    renderLive();
    toast("Referans alındı: birim ağırlık " + pw.toFixed(6) + " " + live.unit, "ok");
  });

  // ürünler
  $("btnImportProducts").addEventListener("click", () => $("fileProducts").click());
  $("fileProducts").addEventListener("change", (e) => {
    if (e.target.files[0]) importProductsFile(e.target.files[0]);
    e.target.value = "";
  });
  $("btnExportProducts").addEventListener("click", exportProducts);
  $("btnAddProduct").addEventListener("click", () => openProductDialog(-1));
  $("btnClearProducts").addEventListener("click", () => {
    if (!products.length) return;
    if (confirm(products.length + " ürünün tümü silinsin mi?")) { products = []; saveProducts(); renderProducts(); }
  });
  $("tblProducts").addEventListener("click", (e) => {
    const del = e.target.closest("[data-delp]"), edit = e.target.closest("[data-edit]");
    if (del) { products.splice(+del.dataset.delp, 1); saveProducts(); renderProducts(); }
    else if (edit) openProductDialog(+edit.dataset.edit);
  });
  $("frmProduct").addEventListener("submit", (e) => {
    if (e.submitter && e.submitter.value === "cancel") return;
    const prod = {
      code: $("prodCode").value.trim(), name: $("prodName").value.trim(),
      target: $("prodTarget").value === "" ? null : parseFloat($("prodTarget").value),
      tolMinus: $("prodTolMinus").value === "" ? null : parseFloat($("prodTolMinus").value),
      tolPlus: $("prodTolPlus").value === "" ? null : parseFloat($("prodTolPlus").value),
      pieceWeight: $("prodPiece").value === "" ? null : parseFloat($("prodPiece").value),
      tare: $("prodTare").value === "" ? null : parseFloat($("prodTare").value),
      unit: $("prodUnit").value,
    };
    if (editIndex >= 0) products[editIndex] = prod;
    else if (products.some((p) => p.code === prod.code)) { toast("Bu kod zaten var: " + prod.code, "err"); e.preventDefault(); return; }
    else products.push(prod);
    saveProducts(); renderProducts();
  });

  // kayıtlar
  ["fltFrom", "fltTo", "fltText"].forEach((id) => $(id).addEventListener("input", renderRecords));
  $("btnExportXlsx").addEventListener("click", exportRecordsXlsx);
  $("btnExportCsv").addEventListener("click", exportRecordsCsv);
  $("btnClearRecords").addEventListener("click", () => {
    const rows = filteredRecords();
    if (!rows.length) return;
    if (confirm(rows.length + " kayıt (filtreye uyan) silinsin mi? Bu işlem geri alınamaz.")) {
      const ids = new Set(rows.map((r) => r.id));
      records = records.filter((r) => !ids.has(r.id));
      saveRecords(); renderRecords(); renderRecent(); renderSessionStats();
      toast(ids.size + " kayıt silindi");
    }
  });
  $("tblRecords").addEventListener("click", (e) => {
    const del = e.target.closest("[data-del]");
    if (del && confirm("Bu kayıt silinsin mi?")) deleteRecord(del.dataset.del);
  });
  $("btnGotoRecords").addEventListener("click", () => document.querySelector('[data-tab="kayitlar"]').click());

  // komut gönderme
  $("btnSendCmd").addEventListener("click", () => {
    const cmd = $("inpSendCmd").value;
    if (!cmd) return;
    if (!live.connected) { toast("Önce teraziye bağlanın", "warn"); return; }
    serial.send(cmd);
  });

  // yedekleme
  $("btnBackup").addEventListener("click", () => {
    const blob = new Blob([JSON.stringify({ version: 1, settings, products, records }, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "terazipro-yedek-" + fileStamp() + ".json";
    a.click();
    URL.revokeObjectURL(a.href);
  });
  $("btnRestore").addEventListener("click", () => $("fileRestore").click());
  $("fileRestore").addEventListener("change", (e) => {
    const f = e.target.files[0];
    if (!f) return;
    const r = new FileReader();
    r.onload = () => {
      try {
        const data = JSON.parse(r.result);
        if (data.settings) settings = { ...DEFAULT_SETTINGS, ...data.settings };
        if (Array.isArray(data.products)) products = data.products;
        if (Array.isArray(data.records)) records = data.records;
        saveSettings(); saveProducts(); saveRecords();
        settingsToUi(); renderProducts(); renderRecords(); renderRecent(); renderSessionStats();
        toast("Yedek geri yüklendi", "ok");
      } catch { toast("Yedek dosyası okunamadı", "err"); }
    };
    r.readAsText(f);
    e.target.value = "";
  });
  $("btnFactoryReset").addEventListener("click", () => {
    if (confirm("Tüm ayarlar, ürünler ve kayıtlar silinecek. Emin misiniz?")) {
      Object.values(LS_KEYS).forEach((k) => localStorage.removeItem(k));
      location.reload();
    }
  });

  window.addEventListener("resize", () => { if (activeTab === "kayitlar") drawChart(filteredRecords().slice(-120)); });

  // bağlantı koparsa (kablo çekildi vb.)
  if (serial.supported()) {
    navigator.serial.addEventListener("disconnect", () => { if (live.connected) serial.disconnect(); });
  }
}

/* ------------------------------------------------------------------ *
 *  Başlatma
 * ------------------------------------------------------------------ */
function init() {
  if (!serial.supported()) {
    $("serialWarn").classList.remove("hidden");
    $("btnConnect").disabled = true;
  }
  settingsToUi();
  bindSettings();
  bindEvents();
  renderProducts();
  restoreFormState();
  applyProductToModes(selectedProduct());
  renderRecent();
  renderRecords();
  renderSessionStats();
  renderCheckCounters();
  renderLive();
  setInterval(() => { // "son veri" yaşını güncelle
    const age = live.lastDataTs ? Date.now() - live.lastDataTs : Infinity;
    $("lastDataChip").textContent = !isFinite(age) ? "Veri yok" :
      age < 3000 ? "● Canlı veri" : "Son veri " + Math.round(age / 1000) + " sn önce";
  }, 1000);

  // çevrimdışı kullanım için service worker
  if ("serviceWorker" in navigator && (location.protocol === "https:" || location.hostname === "localhost")) {
    navigator.serviceWorker.register("sw.js").catch(() => {});
  }
}

document.addEventListener("DOMContentLoaded", init);
