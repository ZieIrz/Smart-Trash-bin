(() => {
  'use strict';

  // =========================================================================
  // Constants & Application State
  // =========================================================================
  const POLL_FALLBACK_MS = 350;
  const SSE_RETRY_AFTER_FALLBACK_MS = 10000;
  const MANUAL_LID_TIMEOUT_MS = 10000;
  const SVG_X_MIN = 165;  // 0 cm at Smart Trash Bin front sensor
  const SVG_X_MAX = 605;  // 100 cm on SVG ruler
  const SVG_SPAN = SVG_X_MAX - SVG_X_MIN; // 440 px -> 4.4 px/cm
  const GAUGE_ARC_LEN = 270.2;

  const state = {
    mode: 'live',            // 'live' | 'sim'
    theme: localStorage.getItem('smartbin_theme') || 'dark',
    audioEnabled: false,
    chartPaused: false,
    chartType: 'line',       // 'line' | 'bar'
    logFilter: 'ALL',        // 'ALL' | 'TERBUKA' | 'TERTUTUP'
    bannerDismissed: false,

    // Latest telemetry
    jarak: null,
    status: null,
    batasJarak: 15,
    lidMode: 'AUTO',         // 'AUTO' | 'OPEN' | 'CLOSE'
    lidModeExpiresAt: null,
    updatedAt: null,
    history: [],
    prevStatus: null,

    // Real-time transport (SSE primary + ETag 304 polling fallback)
    eventSource: null,
    transport: 'sse',        // 'sse' | 'poll'
    sseErrorCount: 0,
    sseRetryTimer: null,
    lastEtag: null,
    lastRenderedStamp: null,
    liveThreshDirty: false,
    liveThreshSaving: false,
    lidModeSaving: false,

    // Simulation state
    simDistance: 32,
    simThreshold: 15,
    simLidMode: 'AUTO',      // 'AUTO' | 'OPEN' | 'CLOSE'
    simLidExpiresAt: null,
    simOpen: false,
    simCloseTimer: null,
    simCloseDeadline: null,
    simAutoPatrol: false,
    simAutoTimer: null,
    simPhase: 0,
    simHistory: [],

    // Timers
    pollTimer: null,
    pollInFlight: false,
    audioCtx: null,
    buzzerResetTimer: null,
    dragging: false
  };

  // =========================================================================
  // DOM Element Cache
  // =========================================================================
  const el = {
    html: document.documentElement,
    connPill: document.getElementById('connPill'),
    connText: document.getElementById('connText'),
    latencyVal: document.getElementById('latencyVal'),
    btnModeLive: document.getElementById('btnModeLive'),
    btnModeSim: document.getElementById('btnModeSim'),
    btnAudio: document.getElementById('btnAudio'),
    btnOpenArch: document.getElementById('btnOpenArch'),
    btnTheme: document.getElementById('btnTheme'),

    demoBanner: document.getElementById('demoBanner'),
    btnTrySimBanner: document.getElementById('btnTrySimBanner'),
    btnDismissBanner: document.getElementById('btnDismissBanner'),

    simPanel: document.getElementById('simPanel'),
    simDistSlider: document.getElementById('simDistSlider'),
    simDistLabel: document.getElementById('simDistLabel'),
    simThreshSlider: document.getElementById('simThreshSlider'),
    simThreshLabel: document.getElementById('simThreshLabel'),
    btnAutoPatrol: document.getElementById('btnAutoPatrol'),
    btnPushApi: document.getElementById('btnPushApi'),

    // Digital Twin SVG
    twinStage: document.getElementById('twinStage'),
    twinSvg: document.getElementById('twinSvg'),
    twinAngleTag: document.getElementById('twinAngleTag'),
    twinDragHint: document.getElementById('twinDragHint'),
    triggerZoneRect: document.getElementById('triggerZoneRect'),
    triggerLine: document.getElementById('triggerLine'),
    triggerLineLabel: document.getElementById('triggerLineLabel'),
    sonarCone: document.getElementById('sonarCone'),
    measureLine: document.getElementById('measureLine'),
    measurePill: document.getElementById('measurePill'),
    measureText: document.getElementById('measureText'),
    targetObject: document.getElementById('targetObject'),

    // Virtual Hardware Strip
    lcdLine1: document.getElementById('lcdLine1'),
    lcdLine2: document.getElementById('lcdLine2'),
    buzzerBars: document.getElementById('buzzerBars'),
    buzzerStateText: document.getElementById('buzzerStateText'),
    servoAngleVal: document.getElementById('servoAngleVal'),
    servoAngleBar: document.getElementById('servoAngleBar'),

    // Gauge & Status
    zoneBadge: document.getElementById('zoneBadge'),
    gaugeArc: document.getElementById('gaugeArc'),
    jarak: document.getElementById('jarak'),
    batas: document.getElementById('batas'),
    liveThresholdBox: document.getElementById('liveThresholdBox'),
    liveThreshSlider: document.getElementById('liveThreshSlider'),
    liveThreshVal: document.getElementById('liveThreshVal'),
    btnApplyThresh: document.getElementById('btnApplyThresh'),
    lastUpdate: document.getElementById('lastUpdate'),
    statusIconBox: document.getElementById('statusIconBox'),
    status: document.getElementById('status'),
    statusCaption: document.getElementById('statusCaption'),
    lidModeBadge: document.getElementById('lidModeBadge'),
    pollBar: document.getElementById('pollBar'),

    // KPIs
    statOpens: document.getElementById('statOpens'),
    statMin: document.getElementById('statMin'),
    statAvg: document.getElementById('statAvg'),
    statMax: document.getElementById('statMax'),

    // Chart & Log
    distanceChart: document.getElementById('distanceChart'),
    btnPauseChart: document.getElementById('btnPauseChart'),
    legendBatas: document.getElementById('legendBatas'),
    sampleCount: document.getElementById('sampleCount'),
    btnExportCsv: document.getElementById('btnExportCsv'),
    btnExportJson: document.getElementById('btnExportJson'),
    logTableBody: document.getElementById('logTableBody'),

    // Modal & Toasts
    archDialog: document.getElementById('archDialog'),
    btnCloseArch: document.getElementById('btnCloseArch'),
    btnCopyCurl: document.getElementById('btnCopyCurl'),
    curlSnippet: document.getElementById('curlSnippet'),
    toastStack: document.getElementById('toastStack')
  };

  // =========================================================================
  // Toast Notifications
  // =========================================================================
  function showToast(message, tone = 'info') {
    const toast = document.createElement('div');
    toast.className = 'toast';
    toast.dataset.tone = tone;
    toast.textContent = message;
    el.toastStack.appendChild(toast);

    setTimeout(() => {
      toast.style.opacity = '0';
      toast.style.transform = 'translateY(8px)';
      toast.style.transition = 'opacity 0.25s ease, transform 0.25s ease';
      setTimeout(() => toast.remove(), 260);
    }, 3000);
  }

  // =========================================================================
  // Web Audio API Buzzer Synthesizer (Matches main.cpp frequencies)
  // =========================================================================
  function playTone(freq, durationMs, delayMs = 0) {
    if (!state.audioEnabled) return;
    try {
      if (!state.audioCtx) {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return;
        state.audioCtx = new AudioCtx();
      }
      if (state.audioCtx.state === 'suspended') {
        state.audioCtx.resume();
      }
      const start = state.audioCtx.currentTime + delayMs / 1000;
      const osc = state.audioCtx.createOscillator();
      const gain = state.audioCtx.createGain();
      osc.type = 'square';
      osc.frequency.setValueAtTime(freq, start);

      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.exponentialRampToValueAtTime(0.06, start + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + durationMs / 1000);

      osc.connect(gain);
      gain.connect(state.audioCtx.destination);
      osc.start(start);
      osc.stop(start + durationMs / 1000 + 0.02);
    } catch {
      // Ignore audio autoplay blocks gracefully
    }
  }

  function triggerBuzzerFeedback(type) {
    clearTimeout(state.buzzerResetTimer);
    el.buzzerBars.classList.add('is-beeping');

    if (type === 'open') {
      el.buzzerStateText.textContent = 'BEEP BUKA • 1500→2000 Hz';
      playTone(1500, 100, 0);
      playTone(2000, 100, 180);
      state.buzzerResetTimer = setTimeout(() => {
        el.buzzerBars.classList.remove('is-beeping');
        el.buzzerStateText.textContent = 'STANDBY • 0 Hz';
      }, 650);
    } else {
      el.buzzerStateText.textContent = 'BEEP TUTUP • 1000 Hz';
      playTone(1000, 250, 0);
      state.buzzerResetTimer = setTimeout(() => {
        el.buzzerBars.classList.remove('is-beeping');
        el.buzzerStateText.textContent = 'STANDBY • 0 Hz';
      }, 650);
    }
  }

  // =========================================================================
  // Theme Engine
  // =========================================================================
  function applyTheme(theme) {
    state.theme = theme;
    el.html.setAttribute('data-theme', theme);
    localStorage.setItem('smartbin_theme', theme);
    if (chartInstance) {
      updateChartTheme();
    }
  }

  // =========================================================================
  // Chart.js Setup + Custom Threshold Reference Line Plugin
  // =========================================================================
  let chartInstance = null;

  const thresholdLinePlugin = {
    id: 'thresholdLine',
    afterDatasetsDraw(chart) {
      const { ctx, chartArea, scales } = chart;
      if (!chartArea || !scales.y) return;

      const yPos = scales.y.getPixelForValue(state.batasJarak);
      if (yPos < chartArea.top || yPos > chartArea.bottom) return;

      const isLight = state.theme === 'light';
      const lineColor = isLight ? '#059669' : '#10b981';

      ctx.save();
      ctx.beginPath();
      ctx.setLineDash([6, 5]);
      ctx.lineWidth = 1.6;
      ctx.strokeStyle = lineColor;
      ctx.moveTo(chartArea.left, yPos);
      ctx.lineTo(chartArea.right, yPos);
      ctx.stroke();

      // Label badge on right side
      const label = `Batas ${state.batasJarak} cm`;
      ctx.font = '600 11px "JetBrains Mono", monospace';
      const textWidth = ctx.measureText(label).width;
      const boxW = textWidth + 14;
      const boxH = 20;
      const boxX = chartArea.right - boxW - 6;
      const boxY = Math.max(chartArea.top + 4, yPos - boxH - 5);

      ctx.setLineDash([]);
      ctx.fillStyle = isLight ? 'rgba(5, 150, 105, 0.14)' : 'rgba(16, 185, 129, 0.2)';
      ctx.beginPath();
      ctx.roundRect(boxX, boxY, boxW, boxH, 6);
      ctx.fill();

      ctx.fillStyle = lineColor;
      ctx.textBaseline = 'middle';
      ctx.fillText(label, boxX + 7, boxY + boxH / 2);
      ctx.restore();
    }
  };

  function getChartColors() {
    const isLight = state.theme === 'light';
    return {
      line: isLight ? '#0284c7' : '#38bdf8',
      fillStart: isLight ? 'rgba(2, 132, 199, 0.28)' : 'rgba(56, 189, 248, 0.34)',
      fillEnd: isLight ? 'rgba(2, 132, 199, 0.01)' : 'rgba(56, 189, 248, 0.0)',
      grid: isLight ? 'rgba(15, 23, 42, 0.07)' : 'rgba(148, 163, 184, 0.11)',
      ticks: isLight ? '#64748b' : '#94a3b8',
      tooltipBg: isLight ? '#0f172a' : '#0b1224',
      tooltipBorder: isLight ? '#334155' : 'rgba(56, 189, 248, 0.35)'
    };
  }

  function createChart(type = 'line') {
    if (typeof Chart === 'undefined' || !el.distanceChart) return;

    if (chartInstance) {
      chartInstance.destroy();
    }

    const ctx = el.distanceChart.getContext('2d');
    const c = getChartColors();
    const gradient = ctx.createLinearGradient(0, 0, 0, 260);
    gradient.addColorStop(0, c.fillStart);
    gradient.addColorStop(1, c.fillEnd);

    const activeHistory = state.mode === 'sim' ? state.simHistory : state.history;
    const labels = activeHistory.map(formatClock);
    const values = activeHistory.map((item) => clampChartValue(item.jarak));

    chartInstance = new Chart(ctx, {
      type,
      data: {
        labels,
        datasets: [{
          label: 'Jarak (cm)',
          data: values,
          borderColor: c.line,
          backgroundColor: type === 'bar' ? c.fillStart : gradient,
          borderWidth: type === 'bar' ? 1.5 : 2.5,
          borderRadius: type === 'bar' ? 6 : 0,
          tension: 0.35,
          fill: type === 'line',
          pointRadius: type === 'line' ? 3 : 0,
          pointHoverRadius: 6,
          pointBackgroundColor: (ctxPoint) => {
            const val = ctxPoint.raw;
            if (val != null && val > 0 && val <= state.batasJarak) {
              return '#10b981';
            }
            return c.line;
          }
        }]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: 'index', intersect: false },
        animation: { duration: 220 },
        scales: {
          y: {
            beginAtZero: true,
            suggestedMax: 80,
            grid: { color: c.grid },
            ticks: {
              color: c.ticks,
              font: { family: '"JetBrains Mono", monospace', size: 11 },
              callback: (v) => `${v} cm`
            }
          },
          x: {
            grid: { display: false },
            ticks: {
              color: c.ticks,
              maxTicksLimit: 8,
              font: { family: '"JetBrains Mono", monospace', size: 10.5 }
            }
          }
        },
        plugins: {
          legend: { display: false },
          tooltip: {
            backgroundColor: c.tooltipBg,
            borderColor: c.tooltipBorder,
            borderWidth: 1,
            padding: 10,
            titleFont: { family: '"JetBrains Mono", monospace', size: 11 },
            bodyFont: { family: '"Plus Jakarta Sans", sans-serif', size: 12 },
            callbacks: {
              label: (item) => {
                const raw = item.raw;
                const statusLabel = raw > 0 && raw <= state.batasJarak ? 'TERBUKA' : 'TERTUTUP';
                return ` Jarak: ${raw} cm (${statusLabel})`;
              }
            }
          }
        }
      },
      plugins: [thresholdLinePlugin]
    });
  }

  function updateChartTheme() {
    createChart(state.chartType);
  }

  function updateChartData(historyArr) {
    if (!chartInstance || state.chartPaused) return;
    chartInstance.data.labels = historyArr.map(formatClock);
    chartInstance.data.datasets[0].data = historyArr.map((item) => clampChartValue(item.jarak));
    chartInstance.update('none');
  }

  function clampChartValue(v) {
    if (v === 0 || v > 400) return 120;
    return Math.min(v, 150);
  }

  // =========================================================================
  // Digital Twin SVG & UI Rendering
  // =========================================================================
  function cmToSvgX(cm) {
    const clamped = Math.max(2, Math.min(100, cm));
    return SVG_X_MIN + (clamped / 100) * SVG_SPAN;
  }

  function renderDigitalTwin(jarak, status, batasJarak) {
    const isOpen = status === 'TERBUKA';
    el.twinStage.classList.toggle('is-open', isOpen);

    // Threshold zone & laser line
    const trigX = cmToSvgX(batasJarak);
    el.triggerZoneRect.setAttribute('width', String(Math.max(8, trigX - SVG_X_MIN)));
    el.triggerLine.setAttribute('x1', String(trigX));
    el.triggerLine.setAttribute('x2', String(trigX));
    el.triggerLineLabel.setAttribute('x', String(trigX));
    el.triggerLineLabel.textContent = `BATAS ${batasJarak}cm`;

    // Target hand/trash position
    const displayCm = (jarak === null || jarak === 0 || jarak > 400) ? 100 : jarak;
    const objX = cmToSvgX(displayCm);
    el.targetObject.setAttribute('transform', `translate(${objX.toFixed(1)}, 78)`);

    // Sonar detection cone from front HY-SRF05 sensor on Smart Bin
    const conePoints = `${SVG_X_MIN},108 ${objX.toFixed(1)},76 ${objX.toFixed(1)},152 ${SVG_X_MIN},128`;
    el.sonarCone.setAttribute('points', conePoints);
    el.sonarCone.setAttribute('fill', isOpen ? 'url(#beamAlertGrad)' : 'url(#beamGrad)');

    // Distance measurement bar
    el.measureLine.setAttribute('x2', objX.toFixed(1));
    const midX = Math.max(SVG_X_MIN + 38, (SVG_X_MIN + objX) / 2);
    el.measurePill.setAttribute('x', (midX - 33).toFixed(1));
    el.measureText.setAttribute('x', midX.toFixed(1));
    el.measureText.textContent = (jarak === null)
      ? '-- cm'
      : (jarak === 0 || jarak > 400 ? '>400 cm' : `${jarak} cm`);

    // Lid servo angle indicators
    const angle = isOpen ? 90 : 0;
    el.twinAngleTag.textContent = `TUTUP: ${angle}°`;
    el.servoAngleVal.textContent = `${angle}° / 90°`;
    el.servoAngleBar.style.width = isOpen ? '100%' : '0%';
  }

  function renderVirtualLCD(jarak, status) {
    let line1 = 'Jarak : -- cm   ';
    if (jarak !== null) {
      if (jarak === 0 || jarak > 400) {
        line1 = 'Jarak : >400 cm ';
      } else {
        line1 = `Jarak : ${jarak} cm`.padEnd(16, ' ');
      }
    }
    const statusText = status || 'MENUNGGU';
    const line2 = `Status: ${statusText}`.padEnd(16, ' ');

    el.lcdLine1.textContent = line1.slice(0, 16);
    el.lcdLine2.textContent = line2.slice(0, 16);
  }

  function renderGaugeAndStatus(jarak, status, batasJarak, updatedAt) {
    el.batas.textContent = batasJarak;
    el.legendBatas.textContent = batasJarak;

    if (jarak === null) {
      el.jarak.textContent = '--';
      el.gaugeArc.style.strokeDashoffset = String(GAUGE_ARC_LEN);
      el.zoneBadge.dataset.zone = 'idle';
      el.zoneBadge.textContent = 'MENUNGGU';
      return;
    }

    const outOfRange = jarak === 0 || jarak > 400;
    el.jarak.textContent = outOfRange ? '> 400' : String(jarak);

    // Fill radial arc (closer = higher fill intensity OR direct 0-100cm scale)
    const ratio = outOfRange ? 1 : Math.max(0.03, Math.min(1, jarak / 100));
    el.gaugeArc.style.strokeDashoffset = String((GAUGE_ARC_LEN * (1 - ratio)).toFixed(1));

    // Proximity zone badge
    if (!outOfRange && jarak <= batasJarak) {
      el.zoneBadge.dataset.zone = 'trigger';
      el.zoneBadge.textContent = 'ZONA PEMICU';
    } else if (!outOfRange && jarak <= batasJarak * 2.2) {
      el.zoneBadge.dataset.zone = 'warning';
      el.zoneBadge.textContent = 'MENDEKAT';
    } else {
      el.zoneBadge.dataset.zone = 'safe';
      el.zoneBadge.textContent = 'AREA AMAN';
    }

    // Status Card
    const isOpen = status === 'TERBUKA';
    el.status.textContent = status;
    el.status.className = 'status-big ' + (isOpen ? 'is-open' : 'is-closed');
    el.statusIconBox.dataset.status = status;

    const activeLidMode = state.mode === 'sim' ? state.simLidMode : state.lidMode;
    const activeLidDeadline = state.mode === 'sim' ? state.simLidExpiresAt : state.lidModeExpiresAt;
    const remManual = activeLidDeadline ? Math.max(0, (activeLidDeadline - Date.now()) / 1000).toFixed(1) : null;

    if (state.mode === 'sim' && state.simCloseDeadline) {
      const rem = Math.max(0, (state.simCloseDeadline - Date.now()) / 1000).toFixed(1);
      el.statusCaption.textContent = `Tangan menjauh — tutup sampah menutup dalam ${rem} dtk...`;
    } else if (activeLidMode === 'OPEN') {
      if (state.mode === 'live' && !isOpen) {
        el.statusCaption.textContent = remManual !== null
          ? `Perintah BUKA dikirim • Menunggu ESP8266 (${remManual} dtk)...`
          : 'Perintah BUKA dikirim dari website • Menunggu konfirmasi ESP8266...';
      } else {
        el.statusCaption.textContent = remManual !== null
          ? `Mode Buka Paksa • Kembali otomatis dalam ${remManual} dtk...`
          : 'Mode Buka Paksa dari Website • Tutup terbuka';
      }
    } else if (activeLidMode === 'CLOSE') {
      if (state.mode === 'live' && isOpen) {
        el.statusCaption.textContent = remManual !== null
          ? `Perintah TUTUP dikirim • Menunggu ESP8266 (${remManual} dtk)...`
          : 'Perintah TUTUP dikirim dari website • Menunggu konfirmasi ESP8266...';
      } else {
        el.statusCaption.textContent = remManual !== null
          ? `Mode Tutup Paksa • Kembali otomatis dalam ${remManual} dtk...`
          : 'Mode Tutup Paksa dari Website • Sensor dinonaktifkan sementara';
      }
    } else if (isOpen) {
      el.statusCaption.textContent = `Tangan/objek ≤ ${batasJarak} cm terdeteksi • Tutup terbuka 90°`;
    } else {
      el.statusCaption.textContent = 'Tidak ada objek di depan sensor • Tutup rapat 0°';
    }

    if (updatedAt) {
      el.lastUpdate.textContent = formatClock({ time: updatedAt });
    }
  }

  function renderKPIs(historyArr) {
    el.sampleCount.textContent = `${historyArr.length} sampel`;

    if (!historyArr.length) {
      el.statOpens.textContent = '0';
      el.statMin.textContent = '--';
      el.statAvg.textContent = '--';
      el.statMax.textContent = '--';
      return;
    }

    let opens = 0;
    let prev = null;
    const validDistances = [];

    for (const item of historyArr) {
      if (item.status === 'TERBUKA' && prev !== 'TERBUKA') {
        opens += 1;
      }
      prev = item.status;
      if (item.jarak > 0 && item.jarak <= 400) {
        validDistances.push(item.jarak);
      }
    }

    el.statOpens.textContent = String(opens);

    if (validDistances.length) {
      const min = Math.min(...validDistances);
      const max = Math.max(...validDistances);
      const avg = Math.round(validDistances.reduce((a, b) => a + b, 0) / validDistances.length);
      el.statMin.textContent = `${min} cm`;
      el.statAvg.textContent = `${avg} cm`;
      el.statMax.textContent = `${max} cm`;
    } else {
      el.statMin.textContent = '--';
      el.statAvg.textContent = '--';
      el.statMax.textContent = '--';
    }
  }

  function renderLogTable(historyArr) {
    const filtered = historyArr
      .slice()
      .reverse()
      .filter((item) => state.logFilter === 'ALL' || item.status === state.logFilter)
      .slice(0, 30);

    if (!filtered.length) {
      el.logTableBody.innerHTML = '<tr class="empty-row"><td colspan="4">Belum ada data sesuai filter ini.</td></tr>';
      return;
    }

    const fragment = document.createDocumentFragment();
    for (const item of filtered) {
      const tr = document.createElement('tr');
      const isOpen = item.status === 'TERBUKA';
      const distText = (item.jarak === 0 || item.jarak > 400) ? '>400 cm' : `${item.jarak} cm`;
      const pct = (item.jarak === 0 || item.jarak > 400) ? 100 : Math.max(4, Math.min(100, item.jarak));

      tr.innerHTML = `
        <td class="mono">${formatClock(item)}</td>
        <td class="mono"><strong>${distText}</strong></td>
        <td>
          <div class="mini-bar-track" aria-hidden="true">
            <div class="mini-bar-fill ${isOpen ? 'is-open' : ''}" style="width: ${pct}%"></div>
          </div>
        </td>
        <td><span class="status-chip ${isOpen ? 'open' : 'closed'}">${item.status}</span></td>
      `;
      fragment.appendChild(tr);
    }

    el.logTableBody.replaceChildren(fragment);
  }

  function formatClock(item) {
    const d = new Date(item.time || Date.now());
    return d.toLocaleTimeString('id-ID', { hour12: false });
  }

  function applyTelemetryUpdate({ jarak, status, batasJarak, updatedAt, history }) {
    // Detect transition for buzzer + toast
    if (state.prevStatus !== null && state.prevStatus !== status) {
      if (status === 'TERBUKA') {
        triggerBuzzerFeedback('open');
        showToast(`Tangan terdeteksi (${jarak} cm) — Tutup sampah TERBUKA 90°`, 'success');
      } else {
        triggerBuzzerFeedback('close');
        showToast('Area aman — Tutup sampah kembali TERTUTUP 0°', 'info');
      }
    }
    state.prevStatus = status;

    state.jarak = jarak;
    state.status = status;
    state.batasJarak = batasJarak;
    state.updatedAt = updatedAt;

    renderDigitalTwin(jarak, status, batasJarak);
    renderVirtualLCD(jarak, status);
    renderGaugeAndStatus(jarak, status, batasJarak, updatedAt);
    renderKPIs(history);
    renderLogTable(history);
    updateChartData(history);
  }

  // =========================================================================
  // Live Mode: Real-Time SSE (EventSource) + ETag 304 Fast Polling Fallback
  // =========================================================================
  function syncLiveThresholdUI(batas, force = false) {
    if (!el.liveThreshSlider || (!force && state.liveThreshDirty)) return;
    const clamped = Math.max(5, Math.min(60, Math.round(Number(batas) || 15)));
    el.liveThreshSlider.value = String(clamped);
    el.liveThreshVal.textContent = `${clamped} cm`;
    document.querySelectorAll('[data-live-thresh]').forEach((btn) => {
      btn.classList.toggle('is-selected', Number(btn.dataset.liveThresh) === clamped);
    });
  }

  async function saveLiveThreshold(newVal) {
    const batas = Math.max(5, Math.min(60, Math.round(Number(newVal) || 15)));
    if (state.liveThreshSaving) return;

    state.liveThreshSaving = true;
    state.liveThreshDirty = false;
    syncLiveThresholdUI(batas, true);

    // Pembaruan optimistik agar garis batas di Digital Twin & Grafik langsung bergerak
    state.batasJarak = batas;
    el.batas.textContent = String(batas);
    el.legendBatas.textContent = String(batas);
    renderDigitalTwin(state.jarak, state.status || 'TERTUTUP', batas);
    if (chartInstance) chartInstance.update('none');

    if (el.btnApplyThresh) {
      el.btnApplyThresh.disabled = true;
      el.btnApplyThresh.textContent = 'Menyimpan...';
    }

    try {
      const res = await fetch('/api/sensor', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ batasJarak: batas })
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      const confirmed = Number(json.batasJarak ?? batas);
      state.batasJarak = confirmed;
      state.lastEtag = null;
      syncLiveThresholdUI(confirmed, true);
      showToast(`Batas jarak diubah ke ${confirmed} cm — otomatis tersinkron ke ESP8266`, 'success');
    } catch {
      showToast('Gagal menyimpan batas ke /api/sensor. Pastikan server Vercel aktif.', 'warn');
    } finally {
      state.liveThreshSaving = false;
      if (el.btnApplyThresh) {
        el.btnApplyThresh.disabled = false;
        el.btnApplyThresh.textContent = 'Terapkan';
      }
    }
  }

  function syncLidModeUI(mode, expiresAt = null) {
    const normalized = (mode === 'OPEN' || mode === 'CLOSE') ? mode : 'AUTO';
    const labels = {
      AUTO: 'OTOMATIS',
      OPEN: 'BUKA PAKSA',
      CLOSE: 'TUTUP PAKSA'
    };

    if (el.lidModeBadge) {
      el.lidModeBadge.dataset.mode = normalized;
      if (normalized !== 'AUTO' && expiresAt) {
        const rem = Math.max(0, (expiresAt - Date.now()) / 1000).toFixed(1);
        el.lidModeBadge.textContent = `${labels[normalized]} • ${rem}s`;
      } else {
        el.lidModeBadge.textContent = labels[normalized];
      }
    }

    document.querySelectorAll('[data-lid-mode]').forEach((btn) => {
      const active = btn.dataset.lidMode === normalized;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
  }

  async function autoRevertLiveToAuto() {
    if (state.mode !== 'live' || state.lidMode === 'AUTO' || state.lidModeSaving) return;
    state.lidMode = 'AUTO';
    state.lidModeExpiresAt = null;
    syncLidModeUI('AUTO', null);
    if (state.status) {
      renderGaugeAndStatus(state.jarak, state.status, state.batasJarak, state.updatedAt);
    }

    try {
      await fetch('/api/sensor', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ lidMode: 'AUTO' })
      });
      state.lastEtag = null;
      showToast('Tidak ada tombol ditekan selama 5 detik — kembali ke mode OTOMATIS', 'info');
    } catch {
      // Server juga otomatis mengembalikan ke AUTO berdasarkan lidModeExpiresAt
    }
  }

  async function setLidControlMode(newMode) {
    const mode = (newMode === 'OPEN' || newMode === 'CLOSE') ? newMode : 'AUTO';

    if (state.mode === 'sim') {
      state.simLidMode = mode;
      state.simLidExpiresAt = mode === 'AUTO' ? null : (Date.now() + MANUAL_LID_TIMEOUT_MS);
      syncLidModeUI(mode, state.simLidExpiresAt);
      evaluateSimulationStep(true);
      if (mode === 'OPEN') {
        showToast('Simulasi: Tutup DIBUKA (kembali otomatis dalam 5 detik)', 'success');
      } else if (mode === 'CLOSE') {
        showToast('Simulasi: Tutup DITUTUP (kembali otomatis dalam 5 detik)', 'info');
      } else {
        showToast('Simulasi: mode OTOMATIS aktif', 'info');
      }
      return;
    }

    if (state.lidModeSaving) return;
    state.lidModeSaving = true;
    state.lidMode = mode;
    state.lidModeExpiresAt = mode === 'AUTO' ? null : (Date.now() + MANUAL_LID_TIMEOUT_MS);
    syncLidModeUI(mode, state.lidModeExpiresAt);

    if (state.status) {
      renderGaugeAndStatus(state.jarak, state.status, state.batasJarak, state.updatedAt);
    }

    const buttons = document.querySelectorAll('[data-lid-mode]');
    buttons.forEach((b) => { b.disabled = true; });

    try {
      const res = await fetch('/api/sensor', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ lidMode: mode })
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      const confirmed = (json.lidMode === 'OPEN' || json.lidMode === 'CLOSE') ? json.lidMode : 'AUTO';
      const remainingMs = Number(json.lidModeRemainingMs ?? 0);
      state.lidMode = confirmed;
      state.lidModeExpiresAt = (confirmed !== 'AUTO' && remainingMs > 0) ? (Date.now() + remainingMs) : null;
      state.lastEtag = null;
      syncLidModeUI(confirmed, state.lidModeExpiresAt);

      if (confirmed === 'OPEN') {
        showToast('Perintah BUKA dikirim — kembali otomatis dalam 5 detik jika tidak ditekan lagi', 'success');
      } else if (confirmed === 'CLOSE') {
        showToast('Perintah TUTUP dikirim — kembali otomatis dalam 5 detik jika tidak ditekan lagi', 'info');
      } else {
        showToast('Mode OTOMATIS aktif — sensor ultrasonik kembali mengontrol tutup', 'success');
      }
    } catch {
      showToast('Gagal mengirim perintah kontrol ke /api/sensor. Pastikan server Vercel aktif.', 'warn');
    } finally {
      state.lidModeSaving = false;
      buttons.forEach((b) => { b.disabled = false; });
    }
  }

  function updateLiveOnlineIndicator() {
    if (state.mode !== 'live' || !state.updatedAt) return;
    const diffSec = (Date.now() - new Date(state.updatedAt).getTime()) / 1000;
    const isOnline = diffSec < 15;
    el.connPill.dataset.state = isOnline ? 'online' : 'offline';
    el.connText.textContent = isOnline ? 'ESP8266 Online' : 'ESP8266 Offline';
    el.demoBanner.hidden = isOnline || state.bannerDismissed;
  }

  function handleLiveSensorPayload(data, transportLabel) {
    if (state.mode !== 'live' || !data) return;

    const batas = Number(data.batasJarak ?? 15);
    const prevLidMode = state.lidMode;
    const lidMode = (data.lidMode === 'OPEN' || data.lidMode === 'CLOSE') ? data.lidMode : 'AUTO';
    const remainingMs = Number(data.lidModeRemainingMs ?? 0);

    state.batasJarak = batas;
    state.lidMode = lidMode;
    state.lidModeExpiresAt = (lidMode !== 'AUTO' && remainingMs > 0) ? (Date.now() + remainingMs) : null;
    syncLiveThresholdUI(batas);
    syncLidModeUI(lidMode, state.lidModeExpiresAt);

    if (prevLidMode !== 'AUTO' && lidMode === 'AUTO' && state.status) {
      renderGaugeAndStatus(state.jarak, state.status, batas, state.updatedAt);
    }

    if (data.updatedAt) {
      state.updatedAt = data.updatedAt;
      updateLiveOnlineIndicator();

      if (transportLabel === 'sse') {
        const ageMs = Date.now() - new Date(data.updatedAt).getTime();
        el.latencyVal.textContent = (ageMs >= 0 && ageMs < 5000)
          ? `SSE • ${Math.max(1, Math.round(ageMs))} ms`
          : 'SSE LIVE';
      }

      const stamp = `${data.updatedAt}|${data.seq ?? ''}|${data.jarak}|${data.status}|${batas}|${lidMode}`;
      if (stamp === state.lastRenderedStamp) return;
      state.lastRenderedStamp = stamp;

      state.history = Array.isArray(data.history) ? data.history : [];
      applyTelemetryUpdate({
        jarak: Number(data.jarak ?? 0),
        status: data.status === 'TERBUKA' ? 'TERBUKA' : 'TERTUTUP',
        batasJarak: batas,
        updatedAt: data.updatedAt,
        history: state.history
      });
    } else {
      el.connPill.dataset.state = 'waiting';
      el.connText.textContent = 'Menunggu ESP8266...';
      if (transportLabel === 'sse') {
        el.latencyVal.textContent = 'SSE LIVE';
      }
      el.demoBanner.hidden = state.bannerDismissed;
      renderDigitalTwin(null, 'TERTUTUP', batas);
    }
  }

  function stopPollingFallback() {
    if (state.pollTimer) {
      clearInterval(state.pollTimer);
      state.pollTimer = null;
    }
  }

  function stopSseStream() {
    if (state.eventSource) {
      state.eventSource.close();
      state.eventSource = null;
    }
    if (state.sseRetryTimer) {
      clearTimeout(state.sseRetryTimer);
      state.sseRetryTimer = null;
    }
  }

  function stopLiveTransport() {
    stopSseStream();
    stopPollingFallback();
  }

  function startPollingFallback() {
    state.transport = 'poll';
    stopPollingFallback();
    fetchLiveSensorData();
    state.pollTimer = setInterval(fetchLiveSensorData, POLL_FALLBACK_MS);

    // Coba kembali ke SSE secara berkala setelah jeda singkat
    if (!state.sseRetryTimer && typeof EventSource !== 'undefined') {
      state.sseRetryTimer = setTimeout(() => {
        state.sseRetryTimer = null;
        if (state.mode === 'live' && document.visibilityState !== 'hidden') {
          startSseStream();
        }
      }, SSE_RETRY_AFTER_FALLBACK_MS);
    }
  }

  function startSseStream() {
    if (state.mode !== 'live' || document.visibilityState === 'hidden') return;
    if (typeof EventSource === 'undefined') {
      startPollingFallback();
      return;
    }

    stopLiveTransport();
    state.transport = 'sse';
    state.sseErrorCount = 0;

    try {
      const es = new EventSource('/api/sensor?stream=1');
      state.eventSource = es;

      es.addEventListener('open', () => {
        state.sseErrorCount = 0;
        stopPollingFallback();
      });

      const onSensorEvent = (event) => {
        state.sseErrorCount = 0;
        try {
          const data = JSON.parse(event.data);
          handleLiveSensorPayload(data, 'sse');
        } catch {
          // Abaikan frame JSON rusak
        }
      };

      es.addEventListener('sensor', onSensorEvent);
      es.onmessage = onSensorEvent;

      es.onerror = () => {
        state.sseErrorCount += 1;
        // Jika gagal beruntun (mis. proxy memblokir SSE atau preview statis), pindah ke polling cepat
        if (state.sseErrorCount >= 3) {
          stopSseStream();
          startPollingFallback();
        }
      };
    } catch {
      startPollingFallback();
    }
  }

  async function fetchLiveSensorData() {
    if (state.mode !== 'live' || state.pollInFlight || document.visibilityState === 'hidden') return;
    state.pollInFlight = true;

    const t0 = performance.now();
    try {
      const headers = {};
      if (state.lastEtag) {
        headers['If-None-Match'] = state.lastEtag;
      }

      const res = await fetch('/api/sensor', { cache: 'no-store', headers });
      const latency = Math.max(1, Math.round(performance.now() - t0));
      el.latencyVal.textContent = `${latency} ms`;

      if (res.status === 304) {
        updateLiveOnlineIndicator();
        return;
      }

      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const etag = res.headers.get('ETag');
      if (etag) state.lastEtag = etag;

      const data = await res.json();
      handleLiveSensorPayload(data, 'poll');
    } catch {
      el.connPill.dataset.state = 'offline';
      el.connText.textContent = 'API Tidak Terjangkau';
      el.latencyVal.textContent = 'OFF';
      el.demoBanner.hidden = state.bannerDismissed;
    } finally {
      state.pollInFlight = false;
    }
  }

  // =========================================================================
  // Interactive Simulation Mode Engine (Mimics main.cpp Logic)
  // =========================================================================
  function seedSimulationHistory() {
    if (state.simHistory.length > 0) return;
    const now = Date.now();
    const samples = [58, 52, 44, 31, 19, 12, 10, 14, 28, 40, 32];
    state.simHistory = samples.map((dist, idx) => ({
      jarak: dist,
      status: dist <= state.simThreshold ? 'TERBUKA' : 'TERTUTUP',
      time: new Date(now - (samples.length - idx) * 2000).toISOString()
    }));
  }

  function evaluateSimulationStep(recordHistory = true) {
    const dist = state.simDistance;
    const thresh = state.simThreshold;

    if (state.simLidMode === 'OPEN') {
      if (state.simCloseTimer) {
        clearTimeout(state.simCloseTimer);
        state.simCloseTimer = null;
        state.simCloseDeadline = null;
      }
      state.simOpen = true;
    } else if (state.simLidMode === 'CLOSE') {
      if (state.simCloseTimer) {
        clearTimeout(state.simCloseTimer);
        state.simCloseTimer = null;
        state.simCloseDeadline = null;
      }
      state.simOpen = false;
    } else if (dist > 0 && dist <= thresh) {
      if (state.simCloseTimer) {
        clearTimeout(state.simCloseTimer);
        state.simCloseTimer = null;
        state.simCloseDeadline = null;
      }
      state.simOpen = true;
    } else if (state.simOpen && !state.simCloseTimer) {
      // Exact 2-second hold before closing, matching esp8266 main.cpp
      state.simCloseDeadline = Date.now() + 2000;
      state.simCloseTimer = setTimeout(() => {
        state.simOpen = false;
        state.simCloseTimer = null;
        state.simCloseDeadline = null;
        if (state.mode === 'sim') {
          evaluateSimulationStep(true);
        }
      }, 2000);
    }

    const status = state.simOpen ? 'TERBUKA' : 'TERTUTUP';
    const nowIso = new Date().toISOString();

    if (recordHistory) {
      state.simHistory.push({ jarak: dist, status, time: nowIso });
      if (state.simHistory.length > 60) {
        state.simHistory.shift();
      }
    }

    applyTelemetryUpdate({
      jarak: dist,
      status,
      batasJarak: thresh,
      updatedAt: nowIso,
      history: state.simHistory
    });
  }

  function setSimDistance(val, recordHistory = true) {
    const clamped = Math.max(2, Math.min(100, Math.round(val)));
    state.simDistance = clamped;
    el.simDistSlider.value = String(clamped);
    el.simDistLabel.textContent = `${clamped} cm`;
    evaluateSimulationStep(recordHistory);
  }

  function toggleAutoPatrol(forceState) {
    const next = typeof forceState === 'boolean' ? forceState : !state.simAutoPatrol;
    state.simAutoPatrol = next;
    el.btnAutoPatrol.setAttribute('aria-pressed', String(next));

    if (state.simAutoTimer) {
      clearInterval(state.simAutoTimer);
      state.simAutoTimer = null;
    }

    if (next) {
      showToast('Auto Demo aktif — simulasi penggunaan Smart Trash Bin berjalan', 'info');
      state.simAutoTimer = setInterval(() => {
        state.simPhase += 0.36;
        const wave = 38 + Math.sin(state.simPhase) * 32 + (Math.random() * 4 - 2);
        setSimDistance(wave, true);
      }, 900);
    }
  }

  async function pushSimulationToApi() {
    const payload = {
      jarak: state.simDistance,
      status: state.simOpen ? 'TERBUKA' : 'TERTUTUP',
      batasJarak: state.simThreshold
    };
    el.btnPushApi.disabled = true;
    el.btnPushApi.textContent = 'Mengirim...';
    try {
      const res = await fetch('/api/sensor', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      showToast(`Terkirim ke /api/sensor: ${payload.jarak} cm (${payload.status})`, 'success');
    } catch {
      showToast('API /api/sensor hanya aktif saat dijalankan di Vercel / vercel dev.', 'warn');
    } finally {
      el.btnPushApi.disabled = false;
      el.btnPushApi.textContent = 'Kirim ke API';
    }
  }

  // =========================================================================
  // Mode Switching
  // =========================================================================
  function switchMode(newMode) {
    state.mode = newMode;
    const isSim = newMode === 'sim';

    el.btnModeLive.classList.toggle('is-active', !isSim);
    el.btnModeLive.setAttribute('aria-pressed', String(!isSim));
    el.btnModeSim.classList.toggle('is-active', isSim);
    el.btnModeSim.setAttribute('aria-pressed', String(isSim));

    el.simPanel.hidden = !isSim;
    if (el.liveThresholdBox) {
      el.liveThresholdBox.hidden = isSim;
    }
    el.twinDragHint.hidden = !isSim;
    el.twinStage.classList.toggle('is-draggable', isSim);

    if (isSim) {
      stopLiveTransport();
      el.demoBanner.hidden = true;
      el.connPill.dataset.state = 'sim';
      el.connText.textContent = 'Mode Simulasi Aktif';
      el.latencyVal.textContent = 'LOCAL';
      el.pollBar.classList.remove('is-ticking');

      seedSimulationHistory();
      syncLidModeUI(state.simLidMode, state.simLidExpiresAt);
      state.prevStatus = state.simOpen ? 'TERBUKA' : 'TERTUTUP';
      evaluateSimulationStep(false);
      showToast('Mode Simulasi aktif — geser slider atau seret tangan ke Smart Trash Bin!', 'info');
    } else {
      toggleAutoPatrol(false);
      el.pollBar.classList.add('is-ticking');
      syncLidModeUI(state.lidMode, state.lidModeExpiresAt);
      state.prevStatus = null;
      state.lastRenderedStamp = null;
      state.lastEtag = null;
      startSseStream();
    }
  }

  // =========================================================================
  // Direct SVG Dragging on Digital Twin (Simulation Mode)
  // =========================================================================
  function bindDigitalTwinDrag() {
    function pointerToCm(clientX) {
      const rect = el.twinSvg.getBoundingClientRect();
      const svgX = ((clientX - rect.left) / rect.width) * 680;
      const ratio = (svgX - SVG_X_MIN) / SVG_SPAN;
      return Math.max(2, Math.min(100, Math.round(ratio * 100)));
    }

    el.twinStage.addEventListener('pointerdown', (e) => {
      if (state.mode !== 'sim') return;
      state.dragging = true;
      toggleAutoPatrol(false);
      el.twinStage.classList.add('is-dragging');
      el.twinStage.setPointerCapture(e.pointerId);
      setSimDistance(pointerToCm(e.clientX), false);
    });

    el.twinStage.addEventListener('pointermove', (e) => {
      if (!state.dragging || state.mode !== 'sim') return;
      setSimDistance(pointerToCm(e.clientX), false);
    });

    const endDrag = () => {
      if (!state.dragging) return;
      state.dragging = false;
      el.twinStage.classList.remove('is-dragging');
      evaluateSimulationStep(true);
    };

    el.twinStage.addEventListener('pointerup', endDrag);
    el.twinStage.addEventListener('pointercancel', endDrag);
  }

  // =========================================================================
  // Data Export (CSV & JSON)
  // =========================================================================
  function getActiveHistory() {
    return state.mode === 'sim' ? state.simHistory : state.history;
  }

  function downloadBlob(content, filename, mimeType) {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  function exportCSV() {
    const rows = getActiveHistory();
    if (!rows.length) {
      showToast('Belum ada data untuk diekspor.', 'warn');
      return;
    }
    const header = 'waktu,jarak_cm,status\n';
    const body = rows.map((r) => `${r.time},${r.jarak},${r.status}`).join('\n');
    downloadBlob(header + body, `smart-trash-bin-telemetri-${Date.now()}.csv`, 'text/csv;charset=utf-8');
    showToast(`Berhasil ekspor ${rows.length} baris ke CSV`, 'success');
  }

  function exportJSON() {
    const rows = getActiveHistory();
    if (!rows.length) {
      showToast('Belum ada data untuk diekspor.', 'warn');
      return;
    }
    const payload = {
      exportedAt: new Date().toISOString(),
      device: 'Smart Trash Bin IoT (ESP8266)',
      mode: state.mode,
      batasJarak: state.batasJarak,
      totalSamples: rows.length,
      history: rows
    };
    downloadBlob(JSON.stringify(payload, null, 2), `smart-trash-bin-telemetri-${Date.now()}.json`, 'application/json');
    showToast(`Berhasil ekspor ${rows.length} sampel ke JSON`, 'success');
  }

  // =========================================================================
  // Event Wiring & Bootstrap
  // =========================================================================
  function bindEvents() {
    // Theme toggle
    el.btnTheme.addEventListener('click', () => {
      applyTheme(state.theme === 'dark' ? 'light' : 'dark');
    });

    // Audio toggle
    el.btnAudio.addEventListener('click', () => {
      state.audioEnabled = !state.audioEnabled;
      el.btnAudio.setAttribute('aria-pressed', String(state.audioEnabled));
      if (state.audioEnabled) {
        playTone(1400, 90, 0);
        showToast('Suara Buzzer Virtual aktif (Web Audio)', 'success');
      } else {
        showToast('Suara Buzzer Virtual dimatikan', 'info');
      }
    });

    // Mode switch
    el.btnModeLive.addEventListener('click', () => switchMode('live'));
    el.btnModeSim.addEventListener('click', () => switchMode('sim'));

    // Offline banner actions
    el.btnTrySimBanner.addEventListener('click', () => switchMode('sim'));
    el.btnDismissBanner.addEventListener('click', () => {
      state.bannerDismissed = true;
      el.demoBanner.hidden = true;
    });

    // Live threshold controls (Syncs to Vercel API & ESP8266)
    if (el.liveThreshSlider) {
      el.liveThreshSlider.addEventListener('input', (e) => {
        state.liveThreshDirty = true;
        const val = Number(e.target.value);
        el.liveThreshVal.textContent = `${val} cm`;
        document.querySelectorAll('[data-live-thresh]').forEach((btn) => {
          btn.classList.toggle('is-selected', Number(btn.dataset.liveThresh) === val);
        });
      });
    }

    if (el.btnApplyThresh) {
      el.btnApplyThresh.addEventListener('click', () => {
        saveLiveThreshold(Number(el.liveThreshSlider.value));
      });
    }

    document.querySelectorAll('[data-live-thresh]').forEach((btn) => {
      btn.addEventListener('click', () => {
        saveLiveThreshold(Number(btn.dataset.liveThresh));
      });
    });

    // Remote Lid Open / Close / Auto controls
    document.querySelectorAll('[data-lid-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        setLidControlMode(btn.dataset.lidMode);
      });
    });

    // Simulation controls
    el.simDistSlider.addEventListener('input', (e) => {
      toggleAutoPatrol(false);
      setSimDistance(Number(e.target.value), false);
    });
    el.simDistSlider.addEventListener('change', () => {
      evaluateSimulationStep(true);
    });

    el.simThreshSlider.addEventListener('input', (e) => {
      state.simThreshold = Number(e.target.value);
      el.simThreshLabel.textContent = `${state.simThreshold} cm`;
      evaluateSimulationStep(false);
    });

    document.querySelectorAll('[data-sim-dist]').forEach((btn) => {
      btn.addEventListener('click', () => {
        toggleAutoPatrol(false);
        setSimDistance(Number(btn.dataset.simDist), true);
      });
    });

    el.btnAutoPatrol.addEventListener('click', () => toggleAutoPatrol());
    el.btnPushApi.addEventListener('click', pushSimulationToApi);

    // Chart controls
    document.querySelectorAll('[data-chart-type]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const type = btn.dataset.chartType;
        if (type === state.chartType) return;
        state.chartType = type;
        document.querySelectorAll('[data-chart-type]').forEach((b) => {
          const active = b.dataset.chartType === type;
          b.classList.toggle('is-active', active);
          b.setAttribute('aria-pressed', String(active));
        });
        createChart(type);
      });
    });

    el.btnPauseChart.addEventListener('click', () => {
      state.chartPaused = !state.chartPaused;
      el.btnPauseChart.setAttribute('aria-pressed', String(state.chartPaused));
      el.btnPauseChart.textContent = state.chartPaused ? 'Lanjut' : 'Jeda';
      if (!state.chartPaused) {
        updateChartData(getActiveHistory());
      }
    });

    // Log filters & export
    document.querySelectorAll('[data-filter]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.logFilter = btn.dataset.filter;
        document.querySelectorAll('[data-filter]').forEach((b) => {
          b.classList.toggle('is-active', b.dataset.filter === state.logFilter);
        });
        renderLogTable(getActiveHistory());
      });
    });

    el.btnExportCsv.addEventListener('click', exportCSV);
    el.btnExportJson.addEventListener('click', exportJSON);

    // Native <dialog> Architecture Modal (with backdrop light-dismiss)
    el.btnOpenArch.addEventListener('click', () => {
      if (window.location.origin.startsWith('http')) {
        el.curlSnippet.textContent =
          `curl -X POST ${window.location.origin}/api/sensor \\\n` +
          `  -H "Content-Type: application/json" \\\n` +
          `  -d '{"jarak": 10, "status": "TERBUKA", "batasJarak": 15}'`;
      }
      el.archDialog.showModal();
    });

    el.btnCloseArch.addEventListener('click', () => el.archDialog.close());

    el.archDialog.addEventListener('click', (e) => {
      if (e.target === el.archDialog) {
        el.archDialog.close();
      }
    });

    el.btnCopyCurl.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(el.curlSnippet.textContent);
        showToast('Perintah cURL berhasil disalin!', 'success');
      } catch {
        showToast('Gagal menyalin otomatis — silakan salin manual.', 'warn');
      }
    });

    bindDigitalTwinDrag();
  }

  function init() {
    applyTheme(state.theme);
    bindEvents();
    createChart('line');
    el.pollBar.classList.add('is-ticking');

    // Perbarui hitung mundur tutup otomatis simulasi & auto-kembali mode manual ke OTOMATIS
    setInterval(() => {
      const now = Date.now();
      if (state.mode === 'sim') {
        if (state.simLidMode !== 'AUTO' && state.simLidExpiresAt) {
          if (now >= state.simLidExpiresAt) {
            state.simLidMode = 'AUTO';
            state.simLidExpiresAt = null;
            syncLidModeUI('AUTO', null);
            evaluateSimulationStep(true);
            showToast('Tidak ada tombol ditekan selama 5 detik — kembali ke mode OTOMATIS', 'info');
          } else {
            syncLidModeUI(state.simLidMode, state.simLidExpiresAt);
            renderGaugeAndStatus(state.jarak, state.status, state.batasJarak, state.updatedAt);
          }
        } else if (state.simCloseDeadline) {
          renderGaugeAndStatus(state.jarak, state.status, state.batasJarak, state.updatedAt);
        }
      } else if (state.mode === 'live' && state.lidMode !== 'AUTO' && state.lidModeExpiresAt) {
        if (now >= state.lidModeExpiresAt) {
          autoRevertLiveToAuto();
        } else {
          syncLidModeUI(state.lidMode, state.lidModeExpiresAt);
          if (state.status) {
            renderGaugeAndStatus(state.jarak, state.status, state.batasJarak, state.updatedAt);
          }
        }
      }
    }, 150);

    // Periksa status online/offline secara berkala saat mode live SSE diam
    setInterval(() => {
      if (state.mode === 'live') {
        updateLiveOnlineIndicator();
      }
    }, 2000);

    // Hemat koneksi saat tab tidak aktif, sambung lagi otomatis saat kembali aktif
    document.addEventListener('visibilitychange', () => {
      if (state.mode !== 'live') return;
      if (document.visibilityState === 'hidden') {
        stopLiveTransport();
      } else {
        startSseStream();
      }
    });

    window.addEventListener('beforeunload', stopLiveTransport);

    startSseStream();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
