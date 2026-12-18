/* ==========================================================================
   GRAPES SPS — Real USB Hardware Telemetry & 144H Time-Indexed Engine
   - Strictly requires physical ESP32 USB connection (via Python Bridge or Web Serial).
   - Zero simulated/fake data when disconnected.
   - 144H Run Limit = 12 x 12H + 6 x 24H + 1 x 144H = 19 PNG graphs per factor (114 total).
   - Graphs plot against real elapsed timestamps with progressive X-axis scaling.
   ========================================================================== */

const MAX_RUN_HOURS = 144;
const MAX_RUN_SECONDS = MAX_RUN_HOURS * 3600;

let usbConnected = false;
let hardwareRunning = false;
let activePeriod = "LIVE";
let experimentId = "EXP_AWAITING_USB";
let elapsedSeconds = 0;
let currentBlock = 1;

// Real sensor history array: [{ ts, clock, elapsed_sec, elapsed_hours, mass_g, loss_pct, smart_hum, smart_temp, ctrl_hum, ctrl_temp }]
let realHistory = [];
let minRecordedMass = null;

// Web Serial direct port state (fallback if user opens index.html directly without server.py)
let webSerialPort = null;
let webSerialWriter = null;
let lastWebSerialPacketMs = 0;

const canvasHoverState = {};
let sweepPhase = 0;

// -------------------- 1. TIME FORMATTING --------------------
function formatStopwatch(totalSeconds) {
  const sec = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  const hrs = Math.floor(sec / 3600);
  const mins = Math.floor((sec % 3600) / 60);
  const secs = sec % 60;
  return `${String(hrs).padStart(2, "0")}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

function updateLiveWallClock() {
  const el = document.getElementById("topClockDisplay");
  if (el) el.textContent = new Date().toTimeString().split(" ")[0];
}

// -------------------- 2. STRICT USB CONNECTION & UI LOCK --------------------
function setDisconnectedState(reasonText) {
  usbConnected = false;
  hardwareRunning = false;

  const banner = document.getElementById("topStatusBanner");
  if (banner) {
    banner.textContent = reasonText || "AWAITING USB CONNECTION | CONNECT ESP32 DUAL-BOX VIA USB";
    banner.className = "telemetry-banner disconnected";
  }

  const espBadge = document.getElementById("espConnBadge");
  if (espBadge) {
    espBadge.textContent = "ESP32: DISCONNECTED (NO USB)";
    espBadge.className = "status-offline";
  }

  const queueEl = document.getElementById("espQueueText");
  if (queueEl) queueEl.textContent = "PORT: NONE";

  const syncBadge = document.getElementById("tgSyncBadge");
  if (syncBadge) {
    syncBadge.textContent = "DUAL-BOX: OFFLINE";
    syncBadge.className = "status-offline";
  }

  const timerDisp = document.getElementById("uiStopwatchDisplay");
  if (timerDisp) timerDisp.className = "timer-digits offline";

  const pill = document.getElementById("uiTimerStatePill");
  if (pill) {
    pill.textContent = "AWAITING USB";
    pill.className = "state-pill offline";
  }

  ["noSignalMass", "noSignalLoss", "noSignalHumidity", "noSignalTemp", "noSignalCtrlHumidity", "noSignalCtrlTemp"].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.style.display = "flex";
  });

  ["valMass", "valLoss", "valHumidity", "valTemp", "valCtrlHumidity", "valCtrlTemp"].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.textContent = "---";
  });
}

function applyLiveTelemetryFrame(data) {
  if (!data || !data.usb_connected) {
    setDisconnectedState("ESP32 USB DISCONNECTED — PLUG IN USB TO RESUME");
    return;
  }

  usbConnected = true;
  hardwareRunning = Boolean(data.running);
  elapsedSeconds = Number(data.elapsed_sec || 0);
  currentBlock = Number(data.block || 1);
  if (data.experiment_id) experimentId = data.experiment_id;

  const elapsedHours = elapsedSeconds / 3600;

  // Update Header & USB Status
  const banner = document.getElementById("topStatusBanner");
  if (banner) {
    banner.textContent = "LIVE USB TELEMETRY | SMART BOX & CONTROL BOX ACTIVE";
    banner.className = "telemetry-banner";
  }

  const espBadge = document.getElementById("espConnBadge");
  if (espBadge) {
    espBadge.textContent = "ESP32: CONNECTED (DUAL-BOX)";
    espBadge.className = "status-online";
  }

  const queueEl = document.getElementById("espQueueText");
  if (queueEl) queueEl.textContent = `PORT: ${data.port || "USB-SERIAL"}`;

  const syncBadge = document.getElementById("tgSyncBadge");
  if (syncBadge) {
    syncBadge.textContent = "DUAL-BOX: SYNCED";
    syncBadge.className = "status-online";
  }

  const expBox = document.getElementById("expIdDisplay");
  if (expBox) expBox.textContent = experimentId;

  const metaBlock = document.getElementById("metaBlock");
  if (metaBlock) {
    metaBlock.textContent = `${String(currentBlock).padStart(2, "0")}/12 (${elapsedHours.toFixed(2)}h / 144.0h)`;
  }

  const timerDisp = document.getElementById("uiStopwatchDisplay");
  if (timerDisp) {
    timerDisp.textContent = formatStopwatch(elapsedSeconds);
    timerDisp.className = "timer-digits";
  }

  const pill = document.getElementById("uiTimerStatePill");
  if (pill) {
    pill.textContent = hardwareRunning ? "RUNNING (USB LIVE)" : "PAUSED";
    pill.className = "state-pill";
  }

  // Hide NO SIGNAL overlays where sensor data is valid
  const setOverlay = (id, isOk) => {
    const el = document.getElementById(id);
    if (el) el.style.display = isOk ? "none" : "flex";
  };

  const hasMass = data.mass_g !== null && data.mass_g !== undefined;
  const hasSmart = data.smart_temp !== null && data.smart_hum !== null;
  const hasCtrl = data.ctrl_temp !== null && data.ctrl_hum !== null;

  setOverlay("noSignalMass", hasMass);
  setOverlay("noSignalLoss", hasMass);
  setOverlay("noSignalHumidity", hasSmart);
  setOverlay("noSignalTemp", hasSmart);
  setOverlay("noSignalCtrlHumidity", hasCtrl);
  setOverlay("noSignalCtrlTemp", hasCtrl);

  // Update Digital Readouts
  if (hasMass) {
    const m = Number(data.mass_g);
    document.getElementById("valMass").textContent = m.toFixed(1);
    if (minRecordedMass === null || m < minRecordedMass) minRecordedMass = m;
    document.getElementById("valMinMass").textContent = `MIN: ${minRecordedMass.toFixed(1)}`;
    document.getElementById("valInitMass").textContent = `INIT: ${Number(data.init_mass_g || m).toFixed(1)}`;
    document.getElementById("valLoss").textContent = Number(data.loss_pct || 0).toFixed(1);
    document.getElementById("valLossGrams").textContent = `-${Number(data.loss_g || 0).toFixed(1)}g`;
  }

  if (hasSmart) {
    document.getElementById("valHumidity").textContent = Number(data.smart_hum).toFixed(1);
    document.getElementById("valTemp").textContent = Number(data.smart_temp).toFixed(1);
    document.getElementById("valBlockRight").textContent = `BLK ${String(currentBlock).padStart(2, "0")}/12`;
  }

  if (hasCtrl) {
    document.getElementById("valCtrlHumidity").textContent = Number(data.ctrl_hum).toFixed(1);
    document.getElementById("valCtrlTemp").textContent = Number(data.ctrl_temp).toFixed(1);
  }

  if (Array.isArray(data.history)) {
    realHistory = data.history;
  }
}

// -------------------- 3. PYTHON BRIDGE POLLING & WEB SERIAL DIRECT --------------------
async function pollPythonUsbBridge() {
  // If Web Serial direct mode is active, monitor its heartbeat instead
  if (webSerialPort) {
    if (Date.now() - lastWebSerialPacketMs > 4000) {
      setDisconnectedState("WEB SERIAL USB TIMEOUT — CHECK CABLE");
    }
    return;
  }

  try {
    const res = await fetch("/api/telemetry", { cache: "no-store" });
    if (!res.ok) throw new Error("BRIDGE_UNREACHABLE");
    const payload = await res.json();
    document.getElementById("cloudStatusText").textContent = "USB BRIDGE: ONLINE";
    applyLiveTelemetryFrame(payload);
  } catch (err) {
    document.getElementById("cloudStatusText").textContent = "USB BRIDGE: OFFLINE (USE CONNECT USB)";
    if (!webSerialPort) {
      setDisconnectedState("CONNECT ESP32 VIA USB (RUN server.py OR CLICK CONNECT USB)");
    }
  }
}

async function connectWebSerialDirect() {
  if (!("serial" in navigator)) {
    alert("Web Serial is supported in Chrome / Edge. Or run 'python server.py' to bridge the USB COM port.");
    return;
  }
  try {
    webSerialPort = await navigator.serial.requestPort();
    await webSerialPort.open({ baudRate: 115200 });
    const textEncoder = new TextEncoderStream();
    textEncoder.readable.pipeTo(webSerialPort.writable);
    webSerialWriter = textEncoder.writable.getWriter();

    const textDecoder = new TextDecoderStream();
    webSerialPort.readable.pipeTo(textDecoder.writable);
    const reader = textDecoder.readable.getReader();

    experimentId = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
    experimentId = `EXP_${experimentId.slice(0,8)}_${experimentId.slice(8,14)}`;
    let buffer = "";
    let lastPushSec = -10;

    (async () => {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += value;
        const lines = buffer.split("\n");
        buffer = lines.pop();
        for (const line of lines) {
          const clean = line.trim();
          if (!clean.startsWith("{")) continue;
          try {
            const pkt = JSON.parse(clean);
            if (!("mass_g" in pkt)) continue;
            lastWebSerialPacketMs = Date.now();
            const eSec = Number(pkt.elapsed_sec || 0);
            if (Math.abs(eSec - lastPushSec) >= 5 || realHistory.length === 0) {
              lastPushSec = eSec;
              realHistory.push({
                ts: Date.now(),
                clock: new Date().toTimeString().split(" ")[0],
                elapsed_sec: eSec,
                elapsed_hours: eSec / 3600,
                mass_g: pkt.mass_g,
                loss_pct: pkt.loss_pct,
                smart_hum: pkt.smart_hum,
                smart_temp: pkt.smart_temp,
                ctrl_hum: pkt.ctrl_hum,
                ctrl_temp: pkt.ctrl_temp
              });
            }
            applyLiveTelemetryFrame({
              ...pkt,
              usb_connected: true,
              port: "WEB-SERIAL USB",
              experiment_id: experimentId,
              history: realHistory
            });
          } catch (_) {}
        }
      }
    })();
  } catch (e) {
    console.warn("Web Serial cancelled or failed:", e);
  }
}

async function sendHardwareCommand(cmd) {
  if (!usbConnected) {
    alert("ESP32 is NOT connected via USB. Connect the USB cable first.");
    return;
  }
  if (cmd === "RESET") {
    realHistory = [];
    minRecordedMass = null;
  }
  if (webSerialWriter) {
    await webSerialWriter.write(`CMD:${cmd}\n`);
    return;
  }
  await fetch("/api/command", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cmd })
  });
}

function sendCalibration() {
  const val = document.getElementById("calFactorInput").value;
  sendHardwareCommand(`CAL:${val}`);
  closePinoutModal();
}

// -------------------- 4. 144H PERIOD SELECTION (12x12H + 6x24H + 144H) --------------------
function setGraphPeriod(period, btnEl) {
  activePeriod = period;
  document.querySelectorAll(".softkey[data-period]").forEach(b => b.classList.remove("active"));
  if (btnEl) btnEl.classList.add("active");

  const labels = {
    "LIVE": "LIVE STREAM",
    "12H": "12 HOURS BLOCK (12x12H = 144H)",
    "24H": "24 HOURS DAILY (6x24H = 144H)",
    "144H": "FULL 144 HOURS (6-DAY RUN)"
  };
  const metaPeriod = document.getElementById("metaPeriod");
  if (metaPeriod) metaPeriod.textContent = labels[period] || "LIVE STREAM";
}

function getFilteredTimeSeries(key) {
  const valid = realHistory.filter(p => p[key] !== null && p[key] !== undefined);
  if (valid.length === 0) return [];

  const latestSec = valid[valid.length - 1].elapsed_sec;
  if (activePeriod === "12H") {
    const startSec = Math.max(0, latestSec - 12 * 3600);
    return valid.filter(p => p.elapsed_sec >= startSec);
  }
  if (activePeriod === "24H") {
    const startSec = Math.max(0, latestSec - 24 * 3600);
    return valid.filter(p => p.elapsed_sec >= startSec);
  }
  return valid;
}

// -------------------- 5. TIME-INDEXED PROGRESSIVE WAVEFORM RENDERER --------------------
function hexToRgba(hex, alpha) {
  const c = hex.replace("#", "");
  return `rgba(${parseInt(c.slice(0,2),16)},${parseInt(c.slice(2,4),16)},${parseInt(c.slice(4,6),16)},${alpha})`;
}

function drawTimeIndexedChart(canvasId, seriesKey, strokeColor, unitLabel, minSpan, phase) {
  const canvas = document.getElementById(canvasId);
  if (!canvas) return;
  const box = canvas.parentElement;
  const w = box.clientWidth;
  const h = box.clientHeight;
  if (w <= 10 || h <= 10) return;

  const dpr = window.devicePixelRatio || 1;
  if (canvas.width !== Math.floor(w * dpr) || canvas.height !== Math.floor(h * dpr)) {
    canvas.width = Math.floor(w * dpr);
    canvas.height = Math.floor(h * dpr);
  }

  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  // Grid
  ctx.strokeStyle = "rgba(148, 163, 184, 0.055)";
  ctx.lineWidth = 1;
  for (let x = 0; x < w; x += 64) { ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke(); }
  for (let y = 0; y < h; y += 32) { ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke(); }

  const series = getFilteredTimeSeries(seriesKey);
  if (!usbConnected || series.length === 0) return;

  // Sweep line
  const sweepX = phase * w;
  const sg = ctx.createLinearGradient(sweepX - 70, 0, sweepX, 0);
  sg.addColorStop(0, "rgba(255,255,255,0)");
  sg.addColorStop(1, "rgba(255,255,255,0.035)");
  ctx.fillStyle = sg;
  ctx.fillRect(Math.max(0, sweepX - 70), 0, 70, h);

  const vals = series.map(p => Number(p[seriesKey]));
  let min = Math.min(...vals);
  let max = Math.max(...vals);
  const span = max - min;
  if (span < minSpan) {
    const mid = (max + min) / 2;
    min = mid - minSpan / 2;
    max = mid + minSpan / 2;
  } else {
    min -= span * 0.16;
    max += span * 0.16;
  }

  const padLeft = 14;
  const padRight = 24;
  const padTop = 26;
  const padBottom = 18;
  const drawW = Math.max(20, w - padLeft - padRight);
  const drawH = Math.max(12, h - padTop - padBottom);

  // Proportional Time Axis Scaling!
  // In 144H mode, X-position reflects actual elapsed hours out of 144h (so 5 mins starts at left and grows over 6 days).
  const firstSec = series[0].elapsed_sec;
  const lastSec = series[series.length - 1].elapsed_sec;
  let windowStartSec = firstSec;
  let windowSpanSec = Math.max(60, lastSec - firstSec);

  if (activePeriod === "144H") {
    windowStartSec = 0;
    windowSpanSec = MAX_RUN_SECONDS;
  } else if (activePeriod === "24H") {
    windowStartSec = Math.floor(lastSec / 86400) * 86400;
    windowSpanSec = 86400;
  } else if (activePeriod === "12H") {
    windowStartSec = Math.floor(lastSec / 43200) * 43200;
    windowSpanSec = 43200;
  }

  const pts = series.map(p => {
    const timeRatio = Math.min(1, Math.max(0, (p.elapsed_sec - windowStartSec) / windowSpanSec));
    const x = padLeft + timeRatio * drawW;
    const norm = (Number(p[seriesKey]) - min) / (max - min);
    const y = padTop + (1 - norm) * drawH;
    return { x, y, val: Number(p[seriesKey]), clock: p.clock, hrs: p.elapsed_hours };
  });

  // Draw Time Axis Ticks along bottom
  ctx.fillStyle = "rgba(127, 142, 163, 0.75)";
  ctx.font = "10px Consolas, monospace";
  ctx.textAlign = "center";
  if (activePeriod === "144H") {
    [0, 24, 48, 72, 96, 120, 144].forEach(hr => {
      const tx = padLeft + (hr / 144) * drawW;
      ctx.fillText(`${hr}h`, tx, h - 4);
    });
  } else {
    ctx.textAlign = "left";
    ctx.fillText(series[0].clock, padLeft, h - 4);
    ctx.textAlign = "right";
    ctx.fillText(`${series[series.length - 1].clock} (${series[series.length - 1].elapsed_hours.toFixed(2)}h)`, w - padRight, h - 4);
  }

  // Draw Curve
  ctx.beginPath();
  if (pts.length === 1) {
    ctx.moveTo(padLeft, pts[0].y);
    ctx.lineTo(pts[0].x, pts[0].y);
  } else {
    pts.forEach((pt, i) => (i === 0 ? ctx.moveTo(pt.x, pt.y) : ctx.lineTo(pt.x, pt.y)));
  }
  ctx.strokeStyle = strokeColor;
  ctx.lineWidth = 2.2;
  ctx.stroke();

  // Area fill
  const lastPt = pts[pts.length - 1];
  const firstPt = pts[0];
  ctx.lineTo(lastPt.x, h - padBottom);
  ctx.lineTo(firstPt.x, h - padBottom);
  ctx.closePath();
  const grad = ctx.createLinearGradient(0, padTop, 0, h - padBottom);
  grad.addColorStop(0, hexToRgba(strokeColor, 0.16));
  grad.addColorStop(1, hexToRgba(strokeColor, 0));
  ctx.fillStyle = grad;
  ctx.fill();

  // Live Endpoint Dot
  ctx.fillStyle = hexToRgba(strokeColor, 0.25);
  ctx.beginPath();
  ctx.arc(lastPt.x, lastPt.y, 7, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = strokeColor;
  ctx.beginPath();
  ctx.arc(lastPt.x, lastPt.y, 3.8, 0, Math.PI * 2);
  ctx.fill();

  // Hover Crosshair with Exact Time & Value
  const hover = canvasHoverState[canvasId];
  if (hover && pts.length > 0) {
    let nearest = pts[0];
    let minD = Math.abs(hover.x - pts[0].x);
    for (let i = 1; i < pts.length; i++) {
      const d = Math.abs(hover.x - pts[i].x);
      if (d < minD) { minD = d; nearest = pts[i]; }
    }
    ctx.save();
    ctx.setLineDash([4, 4]);
    ctx.strokeStyle = "rgba(241, 245, 249, 0.45)";
    ctx.beginPath();
    ctx.moveTo(nearest.x, 4);
    ctx.lineTo(nearest.x, h - padBottom);
    ctx.stroke();
    ctx.restore();

    const tip = `${nearest.clock} (${nearest.hrs.toFixed(2)}h): ${nearest.val.toFixed(1)} ${unitLabel}`;
    ctx.font = "bold 11px Consolas, monospace";
    const tw = ctx.measureText(tip).width + 14;
    const bx = Math.min(w - tw - 8, Math.max(8, nearest.x - tw / 2));
    ctx.fillStyle = "rgba(10, 15, 24, 0.95)";
    ctx.strokeStyle = strokeColor;
    ctx.fillRect(bx, 5, tw, 20);
    ctx.strokeRect(bx, 5, tw, 20);
    ctx.fillStyle = "#f1f5f9";
    ctx.textAlign = "center";
    ctx.fillText(tip, bx + tw / 2, 18.5);
  }
}

function animateLoop() {
  sweepPhase = (sweepPhase + 0.0025) % 1;
  drawTimeIndexedChart("canvasMass",         "mass_g",     "#2ee65b", "g",   4.0, sweepPhase);
  drawTimeIndexedChart("canvasLoss",         "loss_pct",   "#38bdf8", "%",   5.0, sweepPhase);
  drawTimeIndexedChart("canvasHumidity",     "smart_hum",  "#e879f9", "%RH", 8.0, sweepPhase);
  drawTimeIndexedChart("canvasTemp",         "smart_temp", "#facc15", "°C",  2.5, sweepPhase);
  drawTimeIndexedChart("canvasCtrlHumidity", "ctrl_hum",   "#2dd4bf", "%RH", 8.0, sweepPhase);
  drawTimeIndexedChart("canvasCtrlTemp",     "ctrl_temp",  "#fb923c", "°C",  2.5, sweepPhase);
  requestAnimationFrame(animateLoop);
}

// -------------------- 6. 144H PNG GENERATOR (12x12H + 6x24H + 144H FINAL = 19/FACTOR) --------------------
function build144hPngManifest() {
  const factors = [
    { key: "mass_g",     name: "MASS",        unit: "g",   color: "#2ee65b" },
    { key: "loss_pct",   name: "MASS_LOSS",   unit: "%",   color: "#38bdf8" },
    { key: "smart_hum",  name: "SMART_HUM",   unit: "%RH", color: "#e879f9" },
    { key: "smart_temp", name: "SMART_TEMP",  unit: "°C",  color: "#facc15" },
    { key: "ctrl_hum",   name: "CTRL_HUM",    unit: "%RH", color: "#2dd4bf" },
    { key: "ctrl_temp",  name: "CTRL_TEMP",   unit: "°C",  color: "#fb923c" }
  ];

  const items = [];
  factors.forEach(f => {
    // 12 x 12H blocks
    for (let b = 1; b <= 12; b++) {
      const startH = (b - 1) * 12;
      const endH = b * 12;
      items.push({
        factor: f.name,
        category: "12H",
        filename: `${f.name}_12H_Block_${String(b).padStart(2,"0")}_${startH}h_to_${endH}h.png`,
        title: `${f.name} — 12H Block ${b}/12 (${startH}h–${endH}h)`,
        startSec: startH * 3600,
        endSec: endH * 3600,
        key: f.key,
        unit: f.unit,
        color: f.color
      });
    }
    // 6 x 24H daily blocks
    for (let d = 1; d <= 6; d++) {
      const startH = (d - 1) * 24;
      const endH = d * 24;
      items.push({
        factor: f.name,
        category: "24H",
        filename: `${f.name}_24H_Day_${d}_${startH}h_to_${endH}h.png`,
        title: `${f.name} — 24H Daily ${d}/6 (${startH}h–${endH}h)`,
        startSec: startH * 3600,
        endSec: endH * 3600,
        key: f.key,
        unit: f.unit,
        color: f.color
      });
    }
    // 1 x 144H Final PNG
    items.push({
      factor: f.name,
      category: "144H",
      filename: `${f.name}_144H_FINAL_0h_to_144h.png`,
      title: `${f.name} — 144H Final Run (0h–144h)`,
      startSec: 0,
      endSec: 144 * 3600,
      key: f.key,
      unit: f.unit,
      color: f.color
    });
  });
  return items;
}

function renderSingleFactorPng(item) {
  const W = 1280, H = 420;
  const cv = document.createElement("canvas");
  cv.width = W; cv.height = H;
  const ctx = cv.getContext("2d");

  ctx.fillStyle = "#06090f";
  ctx.fillRect(0, 0, W, H);
  ctx.strokeStyle = "#1b2536";
  ctx.strokeRect(10, 10, W - 20, H - 20);

  ctx.fillStyle = item.color;
  ctx.font = "bold 18px Consolas, monospace";
  ctx.fillText(`${experimentId} | ${item.title}`, 24, 38);

  const ptsData = realHistory.filter(p =>
    p[item.key] !== null && p[item.key] !== undefined &&
    p.elapsed_sec >= item.startSec && p.elapsed_sec <= item.endSec
  );

  if (ptsData.length === 0) {
    ctx.fillStyle = "#64748b";
    ctx.font = "bold 16px Consolas, monospace";
    ctx.fillText("NO USB DATA RECORDED IN THIS TIME WINDOW YET", 24, 210);
    return cv.toDataURL("image/png");
  }

  const vals = ptsData.map(p => Number(p[item.key]));
  let min = Math.min(...vals), max = Math.max(...vals);
  if (max - min < 1.0) { min -= 1.0; max += 1.0; }

  const spanSec = Math.max(1, item.endSec - item.startSec);
  ctx.beginPath();
  ptsData.forEach((p, idx) => {
    const x = 30 + ((p.elapsed_sec - item.startSec) / spanSec) * (W - 60);
    const y = 70 + (1 - (Number(p[item.key]) - min) / (max - min)) * (H - 120);
    idx === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
  });
  ctx.strokeStyle = item.color;
  ctx.lineWidth = 3;
  ctx.stroke();

  const last = ptsData[ptsData.length - 1];
  ctx.fillStyle = "#f1f5f9";
  ctx.font = "bold 15px Consolas, monospace";
  ctx.textAlign = "right";
  ctx.fillText(`LATEST: ${Number(last[item.key]).toFixed(1)} ${item.unit} @ ${last.elapsed_hours.toFixed(2)}h`, W - 24, 38);

  return cv.toDataURL("image/png");
}

function openPngGalleryModal() {
  const modal = document.getElementById("pngModal");
  modal.style.display = "flex";
  const manifest = build144hPngManifest();

  document.getElementById("pngFilterTabs").innerHTML = `
    <button class="tab-btn active" onclick="renderGallerySubset('144H')">144H FINAL (6)</button>
    <button class="tab-btn" onclick="renderGallerySubset('24H')">24H DAILY (36)</button>
    <button class="tab-btn" onclick="renderGallerySubset('12H')">12H BLOCKS (72)</button>
    <button class="tab-btn" onclick="downloadAll144hZip()">⬇ ZIP ALL 114 PNGs</button>
  `;
  renderGallerySubset("144H", manifest);
}

function renderGallerySubset(cat, preManifest) {
  const manifest = (preManifest || build144hPngManifest()).filter(m => m.category === cat);
  const grid = document.getElementById("pngGridContainer");
  grid.innerHTML = manifest.map(item => {
    const url = renderSingleFactorPng(item);
    return `
      <div style="background:#06090f; border:1px solid #1b2536; padding:8px; border-radius:4px;">
        <img src="${url}" style="width:100%; display:block; border-radius:3px;" />
        <div style="display:flex; justify-content:space-between; align-items:center; margin-top:6px; font-size:11px;">
          <span>${item.title}</span>
          <a href="${url}" download="${item.filename}" style="color:#38bdf8; font-weight:700; text-decoration:none;">⬇ PNG</a>
        </div>
      </div>
    `;
  }).join("");
}

function closePngGalleryModal() {
  document.getElementById("pngModal").style.display = "none";
}

async function downloadAll144hZip() {
  if (typeof JSZip === "undefined") {
    alert("JSZip library unavailable offline.");
    return;
  }
  const manifest = build144hPngManifest();
  const zip = new JSZip();
  manifest.forEach(item => {
    const url = renderSingleFactorPng(item);
    zip.file(`${item.factor}/${item.filename}`, url.split(",")[1], { base64: true });
  });
  const blob = await zip.generateAsync({ type: "blob" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `${experimentId}_144H_114_Charts.zip`;
  a.click();
}

function exportCsvData() {
  if (realHistory.length === 0) {
    window.location.href = "/api/export/csv";
    return;
  }
  const headers = ["clock", "elapsed_sec", "elapsed_hours", "mass_g", "loss_pct", "smart_hum", "smart_temp", "ctrl_hum", "ctrl_temp"];
  const rows = [headers.join(",")];
  realHistory.forEach(p => {
    rows.push([p.clock, p.elapsed_sec, p.elapsed_hours, p.mass_g, p.loss_pct, p.smart_hum, p.smart_temp, p.ctrl_hum, p.ctrl_temp].join(","));
  });
  const blob = new Blob([rows.join("\n")], { type: "text/csv;charset=utf-8;" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `${experimentId}_144H_Real_USB_Data.csv`;
  a.click();
}

function openPinoutModal() { document.getElementById("pinoutModal").style.display = "flex"; }
function closePinoutModal() { document.getElementById("pinoutModal").style.display = "none"; }

// -------------------- 7. BOOTSTRAP --------------------
window.addEventListener("DOMContentLoaded", () => {
  ["canvasMass", "canvasLoss", "canvasHumidity", "canvasTemp", "canvasCtrlHumidity", "canvasCtrlTemp"].forEach(id => {
    const cv = document.getElementById(id);
    if (!cv) return;
    cv.addEventListener("mousemove", e => {
      const r = cv.getBoundingClientRect();
      canvasHoverState[id] = { x: e.clientX - r.left, y: e.clientY - r.top };
    });
    cv.addEventListener("mouseleave", () => delete canvasHoverState[id]);
  });

  setDisconnectedState();
  updateLiveWallClock();
  setInterval(updateLiveWallClock, 1000);
  setInterval(pollPythonUsbBridge, 1000);
  pollPythonUsbBridge();
  requestAnimationFrame(animateLoop);
});
