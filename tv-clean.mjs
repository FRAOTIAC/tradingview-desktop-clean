#!/usr/bin/env node
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, watch } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const STYLE_ID = "tv-clean-style";
const POLL_MS = 3000;
const DEFAULT_CDP_PORT = 9222;

const args = process.argv.slice(2);
if (args.includes("-h") || args.includes("--help")) {
  console.log(`Usage: node tv-clean.mjs [options]

Options:
  --port=<num>         CDP port on 127.0.0.1 (default: 9222, or $TV_CDP_PORT)
  --css=<path>         Path to custom CSS file (default: ./custom.css)
  --attach             Attach to an already running TradingView Desktop instance
  --once               Inject once and exit
  --no-zoom-fix        Keep TradingView's default chart zoom & drag inertia animations
  --no-time-lock       Disable time anchor lock (interval/symbol/replay) & RTH/ETH fallback
  --no-clean-snapshot  Keep TradingView's default snapshot header/footer & copy toast
  --no-popup-dismiss   Disable automatic dismissal of Go Pro / holiday sale popups
  -h, --help           Show this help message`);
  process.exit(0);
}

const attachMode = args.includes("--attach");
const onceMode = args.includes("--once");
const disableZoomFix = args.includes("--no-zoom-fix");
const disableTimeLock = args.includes("--no-time-lock");
const disableCleanSnapshot = args.includes("--no-clean-snapshot");
const disablePopupDismiss = args.includes("--no-popup-dismiss");
const portArg = args.find((a) => a.startsWith("--port="));
const cssArg = args.find((a) => a.startsWith("--css="));
const CSS_PATH = cssArg ? resolve(cssArg.split("=").slice(1).join("=")) : join(__dirname, "custom.css");

async function isPortReady(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/json/version`);
    return r.ok;
  } catch {
    return false;
  }
}

let lastReadError = "";
function readCss() {
  try {
    const text = readFileSync(CSS_PATH, "utf8");
    lastReadError = "";
    const hash = createHash("sha1").update(text).digest("hex");
    return { text, hash };
  } catch (err) {
    if (err.message !== lastReadError) {
      lastReadError = err.message;
      console.error(`[tv-clean] Failed to read ${CSS_PATH}: ${err.message}`);
    }
    return null;
  }
}

// Page-side popup auto-dismisser (inspired by GreasyFork #519311, zero external deps)
const DISMISS_POPUPS_FN = `(() => {
  if (window.__tvCleanObserverV2) return;
  const SALE_RE = /black friday|cyber monday|festive sale|holiday sale|christmas sale|new year sale|easter sale|independence day sale|flash sale|valentine.{0,3}s day sale|end of summer sale|spring sale|summer sale|winter sale|autumn sale|special offer|limited[- ]time offer|save up to \\d+%|explore offers|^the leap(\\W|$)/i;
  const DECLINE_RE = /decline offer|no,? thanks|maybe later|not now/i;

  const closeModal = (modal) => {
    if (!modal) return false;
    for (const btn of modal.querySelectorAll('button, [role="button"]')) {
      const t = (btn.textContent || "").trim();
      if (DECLINE_RE.test(t)) { btn.click(); return true; }
    }
    const closeBtn = modal.querySelector('button[class*="closeButton-"], button[aria-label="Close"], button[class*="close-"], div.tv-dialog__close');
    if (closeBtn) { closeBtn.click(); return true; }
    return false;
  };

  const closeToastGroup = (popup) => {
    if (!popup) return;
    const btn =
      popup.querySelector('div[class*="closeButton-"] > button, button[aria-label="Close"]') ||
      Array.from(popup.querySelectorAll('button')).find((b) => /^close$/i.test((b.textContent || "").trim())) ||
      popup.querySelector('button[data-name*="toast-group-close-button-"]');
    if (btn) btn.click();
  };

  const scan = () => {
    for (const modal of document.querySelectorAll('div[data-dialog-name="gopro"], div[data-dialog-name="gopro-mobile"]')) {
      closeModal(modal);
    }
    for (const modal of document.querySelectorAll('div.tv-dialog__modal-body')) {
      if (SALE_RE.test(modal.textContent || "")) closeModal(modal);
    }
    for (const titlePart of document.querySelectorAll('[class*="title-"] > span[class*="gradient-"]')) {
      if (SALE_RE.test(titlePart.textContent || "")) {
        const modal = titlePart.closest('div[class*="modal-"], div[class*="dialog-"], div[data-qa-id="ui-lib-PopupDialog"]');
        closeModal(modal);
      }
    }
    // Generic promo / coupon / sale toast groups (strictly skips broker orders & price alerts)
    for (const group of document.querySelectorAll('div[class*="toastGroup-"]')) {
      if (group.querySelector('[data-name$="-orders"], [data-name$="-alerts"]')) continue;
      const isPromoGroup = Boolean(
        group.querySelector('[data-name*="promo"], [data-name*="offer"], [data-name*="coupon"], [data-name*="sale"], [data-name*="discount"]')
      );
      if (isPromoGroup || SALE_RE.test(group.textContent || "")) {
        closeToastGroup(group);
      }
    }
  };

  scan();
  let timer = null;
  window.__tvCleanObserverV2 = new MutationObserver(() => {
    if (timer) return;
    timer = setTimeout(() => { timer = null; scan(); }, 250);
  });
  window.__tvCleanObserverV2.observe(document.documentElement, { childList: true, subtree: true });
})()`;

// Disable chart wheel-zoom, keyboard-zoom, drag/pan inertia fling, scroll-to-realtime, and price auto-scale easing.
// Only marks patched once all chart primitives (cw, undoModel, model, paneWidget, timeScale, easer) are mounted.
const DISABLE_ZOOM_ANIMATION_FN = `(() => {
  if (!location.pathname.startsWith("/chart")) return "skip";
  if (window.__tvCleanAnimPatchedV3) return "patched";

  const cw = window.TradingViewApi?._chartWidgetCollection?.activeChartWidget?.value?.();
  const undoModel = cw?.model?.();
  const model = undoModel?.model?.();
  const pw = cw?.paneWidgets?.()?.[0];
  const ts = model?.timeScale?.();
  const panes = model?.panes?.() || [];
  const firstEaser = panes[0]?.defaultPriceScale?.()?.autoScaleEaser?.();

  if (!cw || !undoModel || !model || !pw || !ts || !firstEaser) return "pending";

  const cwProto = Object.getPrototypeOf(cw);
  if (cwProto && typeof cwProto._zoomOnWheel === "function") {
    cwProto._zoomOnWheel = function (e, t, i) {
      this.model().model().zoomTime(e, t, i);
    };
  }

  const pwProto = Object.getPrototypeOf(pw);
  if (pwProto) {
    if (typeof pwProto._createMouseFling === "function") {
      pwProto._createMouseFling = function () {
        return null;
      };
    }
    if (typeof pwProto._startScrollInertia === "function") {
      pwProto._startScrollInertia = function () {
        this._mouseFling = null;
        this._scrollXAnimation = null;
      };
    }
  }

  const tsProto = Object.getPrototypeOf(ts);
  if (tsProto && typeof tsProto.scrollToRealtime === "function" && !tsProto.scrollToRealtime.__tvCleanWrapped) {
    const origScrollToRealtime = tsProto.scrollToRealtime;
    const wrapped = function (_animated, cb) {
      return origScrollToRealtime.call(this, false, cb);
    };
    wrapped.__tvCleanWrapped = true;
    tsProto.scrollToRealtime = wrapped;
  }

  const undoProto = Object.getPrototypeOf(undoModel);
  if (undoProto && typeof undoProto.zoomIn === "function") {
    undoProto.zoomIn = function () {
      const w = this.timeScale().width();
      if (this.canZoomIn()) {
        this.model().interruptTimeScaleAnimation();
        this.startScaleTime(w / 5);
        this.scaleTimeTo(0);
        this.endScaleTime();
      }
    };
  }
  if (undoProto && typeof undoProto.zoomOut === "function") {
    undoProto.zoomOut = function () {
      const w = this.timeScale().width();
      if (this.canZoomOut()) {
        this.model().interruptTimeScaleAnimation();
        this.startScaleTime(0);
        this.scaleTimeTo(w / 5);
        this.endScaleTime();
      }
    };
  }

  const easerProto = Object.getPrototypeOf(firstEaser);
  if (easerProto && typeof easerProto.offer === "function") {
    easerProto.offer = function (_cur, target) {
      this._target = null;
      this._held = null;
      this._armed = false;
      return target;
    };
  }
  for (const pane of panes) {
    pane?.defaultPriceScale?.()?.autoScaleEaser?.()?.finish?.();
  }

  window.__tvCleanAnimPatchedV3 = true;
  return "patched-now";
})()`;

// Keep chart anchored at current historical time on interval/symbol change & replay exit,
// using concentric CameraBoxes (ported from untilt chart-box/chart-camera) so passive switches
// never clobber user zoom intent, plus graceful RTH/ETH/24h session fallback.
const TIME_LOCK_AND_SESSION_GUARD_FN = `(() => {
  if (!location.pathname.startsWith("/chart")) return "skip";
  if (window.__tvCleanTimeLockV19) return "patched";

  const cw = window.TradingViewApi?._chartWidgetCollection?.activeChartWidget?.value?.();
  const undoModel = cw?.model?.();
  const model = undoModel?.model?.();
  const series = model?.mainSeries?.();
  if (!cw || !undoModel || !model || !series) return "pending";

  // Wipe any stale boxes from earlier versions
  model.__tvCleanBoxes = null;

  const DAY_MS = 86400e3;

  const isReplayActive = (m) => {
    const v = m?.isInReplay?.();
    return typeof v === "boolean" ? v : Boolean(v?.value?.());
  };

  const fmtDate = (ms) => {
    try { return new Date(ms).toISOString().slice(0, 10); } catch { return ""; }
  };

  const parseIntervalSec = (ivStr) => {
    const iv = String(ivStr || "1D").toUpperCase();
    const m = iv.match(/^(\\d*)([SMHDW])$/);
    if (m) {
      const n = Number(m[1] || 1);
      const u = m[2];
      if (u === "M") return n * 21 * 86400;
      if (u === "W") return n * 5 * 86400;
      if (u === "D") return n * 86400;
      if (u === "H") return n * 3600;
      if (u === "S") return n;
    }
    const mins = Number(iv);
    return Number.isFinite(mins) && mins > 0 ? mins * 60 : 86400;
  };

  const daysPerBar = (ivStr) => {
    const sec = parseIntervalSec(ivStr);
    if (sec < 86400) return sec / 23400; // 6.5h regular US trading session
    return sec / 86400;
  };

  const midpoint = (b) => (b.fromMs + b.toMs) / 2;

  const showToast = (msg) => {
    let el = document.getElementById("tv-clean-toast");
    if (!el) {
      el = document.createElement("div");
      el.id = "tv-clean-toast";
      Object.assign(el.style, {
        position: "fixed",
        bottom: "48px",
        left: "50%",
        transform: "translateX(-50%)",
        zIndex: "999999",
        background: "rgba(24, 28, 36, 0.92)",
        color: "#e6edf3",
        border: "1px solid rgba(255, 255, 255, 0.14)",
        borderRadius: "8px",
        padding: "8px 14px",
        fontSize: "12px",
        fontFamily: "-apple-system, BlinkMacSystemFont, sans-serif",
        boxShadow: "0 6px 20px rgba(0, 0, 0, 0.35)",
        pointerEvents: "none",
        transition: "opacity 0.2s ease",
        opacity: "0",
      });
      document.body.appendChild(el);
    }
    el.textContent = msg;
    el.style.opacity = "1";
    clearTimeout(el.__hideTimer);
    el.__hideTimer = setTimeout(() => { el.style.opacity = "0"; }, 4000);
  };

  const readVisibleBounds = (m) => {
    try {
      const ts = m.timeScale?.();
      const s = m.mainSeries?.();
      if (!ts || !s) return null;
      const bars = s.bars?.();
      const lastRealSec = bars?.last?.()?.value?.[0];
      const maxAllowedSec = Math.min(
        Math.floor(Date.now() / 1000),
        Number.isFinite(lastRealSec) && lastRealSec > 0 ? lastRealSec : Math.floor(Date.now() / 1000)
      );
      const range = ts.visibleBarsStrictRange?.();
      if (range && bars) {
        const getSec = (idx) => {
          const item = bars.search?.(idx) || bars.valueAt?.(idx);
          return Array.isArray(item) ? item[0] : item?.value?.[0];
        };
        const fromSec = getSec(range.firstBar());
        const rawToSec = getSec(range.lastBar());
        const toSec = Number.isFinite(rawToSec) ? Math.min(rawToSec, maxAllowedSec) : maxAllowedSec;
        if (Number.isFinite(fromSec) && Number.isFinite(toSec) && fromSec > 0 && toSec > fromSec) {
          return { fromMs: fromSec * 1000, toMs: toSec * 1000 };
        }
      }
      const vr = window.TradingViewApi?.activeChart?.()?.getVisibleRange?.();
      if (vr && Number.isFinite(vr.from) && Number.isFinite(vr.to)) {
        const fromSec = Math.min(vr.from, maxAllowedSec);
        const toSec = Math.min(vr.to, maxAllowedSec);
        if (fromSec > 0 && toSec > fromSec) {
          return { fromMs: fromSec * 1000, toMs: toSec * 1000 };
        }
      }
    } catch {}
    return null;
  };

  // Convert standard UTC epoch ms to a TradingView bar index using ts.points()
  // (never tickMarks().nearestIndex(), which stores chart-timezone-shifted timestamps).
  const timeMsToIndex = (m, s, ms, align = "left") => {
    const ts = m?.timeScale?.();
    const bars = s?.bars?.();
    const firstBar = bars?.first?.();
    const lastBar = bars?.last?.();
    if (!ts || !firstBar || !lastBar || !Number.isFinite(ms)) return null;
    const minIdx = firstBar.index;
    const maxIdx = lastBar.index;
    const firstSec = firstBar.value?.[0];
    const lastSec = lastBar.value?.[0];
    const sec = ms / 1000;
    if (Number.isFinite(firstSec) && sec <= firstSec) return minIdx;
    if (Number.isFinite(lastSec) && sec >= lastSec) return maxIdx;

    const clampIdx = (idx) => (Number.isFinite(idx) ? Math.max(minIdx, Math.min(maxIdx, idx)) : null);
    const tp = ts.points?.();
    if (tp && typeof tp.indexOf === "function" && typeof tp.closestIndexLeft === "function") {
      const left = clampIdx(tp.closestIndexLeft(sec));
      const right = clampIdx(tp.indexOf(sec, true));
      if (align === "right") return right ?? left;
      if (align === "nearest") {
        if (left === null) return right;
        if (right === null) return left;
        if (left === right) return left;
        const tl = ts.indexToTimePoint?.(left);
        const tr = ts.indexToTimePoint?.(right);
        if (Number.isFinite(tl) && Number.isFinite(tr)) {
          return Math.abs(sec - tl) <= Math.abs(tr - sec) ? left : right;
        }
        return left;
      }
      return left ?? right;
    }

    const getSecAt = (idx) => {
      const t = ts.indexToTimePoint?.(idx);
      if (Number.isFinite(t)) return t;
      const item = bars.search?.(idx) || bars.valueAt?.(idx);
      return Array.isArray(item) ? item[0] : item?.value?.[0];
    };
    let lo = minIdx;
    let hi = maxIdx;
    while (hi - lo > 1) {
      const mid = Math.floor((lo + hi) / 2);
      const t = getSecAt(mid);
      if (!Number.isFinite(t)) return null;
      if (t <= sec) lo = mid;
      else hi = mid;
    }
    if (align === "right") return getSecAt(lo) === sec ? lo : hi;
    if (align === "nearest") {
      const tl = getSecAt(lo);
      const tr = getSecAt(hi);
      if (Number.isFinite(tl) && Number.isFinite(tr)) {
        return Math.abs(sec - tl) <= Math.abs(tr - sec) ? lo : hi;
      }
    }
    return lo;
  };

  // Only active user gestures (pan/zoom) update CameraBoxes when series is loaded (status === 3).
  const captureUserGesture = (m) => {
    try {
      const s = m?.mainSeries?.();
      const ts = m?.timeScale?.();
      if (!s || !ts || s.__tvCleanProgrammaticMove || s.__tvCleanSwitching || s.isStatusError?.()) return;
      const bars = s.bars?.();
      if (!bars || bars.isEmpty?.()) return;
      const bounds = readVisibleBounds(m);
      if (!bounds) return;
      const iv = String(s.interval?.() || "1D");
      // Guard against mid-switch stale bars (e.g. interval already says "2" while bars are still 1D)
      if (parseIntervalSec(iv) < 3600 && typeof bars.size === "function" && bars.size() >= 10) {
        const lastBar = bars.last?.();
        const firstBar = bars.first?.();
        const maxIdx = lastBar?.index;
        const minIdx = firstBar?.index;
        if (Number.isFinite(maxIdx) && Number.isFinite(minIdx) && maxIdx - minIdx >= 5) {
          const deltas = [];
          for (let i = maxIdx; i > Math.max(minIdx, maxIdx - 5); i--) {
            const t1 = ts.indexToTimePoint?.(i);
            const t0 = ts.indexToTimePoint?.(i - 1);
            if (Number.isFinite(t1) && Number.isFinite(t0) && t1 > t0) deltas.push(t1 - t0);
          }
          if (deltas.length >= 3) {
            deltas.sort((a, b) => a - b);
            if (deltas[Math.floor(deltas.length / 2)] >= 12 * 3600) return;
          }
        }
      }
      // Sanity check: ignore degenerate spans (e.g. < 2 bars of current interval)
      const minSpanMs = parseIntervalSec(iv) * 1000 * 2;
      if (bounds.toMs - bounds.fromMs < minSpanMs) return;
      const atRightEdge = ts.rightOffset() >= -5;
      const lr = ts.logicalRange?.();
      const slots = lr ? Math.max(1, lr.right() - lr.left()) : 100;
      const rightFraction = atRightEdge ? Math.max(0, Math.min(0.85, Math.max(0, ts.rightOffset()) / slots)) : null;
      const prev = m.__tvCleanBoxes;
      m.__tvCleanBoxes = {
        interval: iv,
        current: bounds,
        atRightEdge,
        rightFraction,
        zoom: { ...(prev?.zoom || {}), [iv]: bounds },
      };
    } catch {}
  };

  // Hook pan end & zoom gestures to record user intent
  const ts0 = model.timeScale?.();
  if (ts0) {
    const tsProto = Object.getPrototypeOf(ts0);
    const origEndScroll = tsProto.endScroll?.__tvCleanBoxOrig || tsProto.endScroll;
    if (typeof origEndScroll === "function") {
      const wrappedEnd = function (...args) {
        const r = origEndScroll.apply(this, args);
        if (this._model) captureUserGesture(this._model);
        return r;
      };
      wrappedEnd.__tvCleanBoxOrig = origEndScroll;
      tsProto.endScroll = wrappedEnd;
    }
  }
  const cwProto0 = Object.getPrototypeOf(cw);
  if (cwProto0 && typeof cwProto0._zoomOnWheel === "function") {
    const prevWheel = cwProto0._zoomOnWheel.__tvCleanBoxOrig || cwProto0._zoomOnWheel;
    const wrappedWheel = function (...args) {
      const r = prevWheel.apply(this, args);
      const m = this.model?.()?.model?.();
      if (m) {
        clearTimeout(m.__tvCleanZoomCapTimer);
        m.__tvCleanZoomCapTimer = setTimeout(() => captureUserGesture(m), 80);
      }
      return r;
    };
    wrappedWheel.__tvCleanBoxOrig = prevWheel;
    cwProto0._zoomOnWheel = wrappedWheel;
  }

  // Ensure boxes exist when user hasn't gestured since script attached.
  // For symbol switches, only lock when scrolled into history (!atRightEdge);
  // for interval switches, preserve date span in Live, Historical, AND Bar Replay modes.
  const getOrInitBoxes = (m, allowRightEdge = false) => {
    const ts = m.timeScale?.();
    const s = m.mainSeries?.();
    if (!ts || !s) return null;
    if (m.__tvCleanBoxes) {
      if (!allowRightEdge && m.__tvCleanBoxes.atRightEdge) return null;
      return m.__tvCleanBoxes;
    }
    const atRightEdge = ts.rightOffset() >= -5;
    if (!allowRightEdge && atRightEdge) return null;
    const bounds = readVisibleBounds(m);
    if (!bounds) return null;
    const iv = String(s.interval?.() || "1D");
    const lr = ts.logicalRange?.();
    const slots = lr ? Math.max(1, lr.right() - lr.left()) : 100;
    const rightFraction = atRightEdge ? Math.max(0, Math.min(0.85, Math.max(0, ts.rightOffset()) / slots)) : null;
    m.__tvCleanBoxes = { interval: iv, current: bounds, atRightEdge, rightFraction, zoom: { [iv]: bounds } };
    return m.__tvCleanBoxes;
  };

  const getPlotCapacity = (m) => {
    const ts = m?.timeScale?.();
    const w = ts?.width?.() || 1200;
    const minSpacing = Math.max(ts?.minBarSpacing?.() || 0.5, 1.2);
    return Math.max(50, Math.floor(w / minSpacing));
  };

  // Apple HIG visual density floor: keep candles <= 24 CSS px wide (~55-65 bars on desktop, ~18 on mobile)
  // so switching from intraday (5m/15m) to Daily always shows readable structure instead of a few giant bricks.
  const getMinComfortableBars = (m) => {
    const ts = m?.timeScale?.();
    const w = ts?.width?.() || 1200;
    return Math.max(20, Math.min(80, Math.floor(w / 24)));
  };

  // Translucent focus band showing where the previous fine-timeframe range sits in the expanded coarse view.
  // Tracks zoom and pan in real time via timeScale signals and fades out smoothly after the user stops.
  const flashSourceRangeHighlight = (m, srcFromMs, srcToMs) => {
    try {
      const ts = m?.timeScale?.();
      const table = document.querySelector(".chart-markup-table");
      if (!ts || !table) return;

      const INITIAL_HOLD_MS = 850;
      const FADE_MS = 550;
      const ACCEL_FADE_MS = 220;
      const BORDER_COLOR = "rgba(91, 156, 246, 0.34)";

      const computeRect = () => {
        const s = m?.mainSeries?.();
        const iFrom = timeMsToIndex(m, s, srcFromMs, "left");
        const iTo = timeMsToIndex(m, s, srcToMs, "left");
        if (!Number.isFinite(iFrom) || !Number.isFinite(iTo)) return null;
        const spacing = ts.barSpacing?.() || 8;
        let rawX1 = ts.indexToCoordinate(Math.min(iFrom, iTo)) - spacing / 2;
        let rawX2 = ts.indexToCoordinate(Math.max(iFrom, iTo)) + spacing / 2;
        if (!Number.isFinite(rawX1) || !Number.isFinite(rawX2)) return null;
        const minW = Math.max(6, Math.min(spacing, 32));
        if (rawX2 - rawX1 < minW) {
          const mid = (rawX1 + rawX2) / 2;
          rawX1 = mid - minW / 2;
          rawX2 = mid + minW / 2;
        }
        return { rawX1, rawX2 };
      };

      let tableRect = table.getBoundingClientRect();
      const initGeo = computeRect();
      if (!initGeo) return;
      const initPlotW = Math.min(tableRect.width, ts.width?.() || tableRect.width);
      const initW = Math.min(initPlotW, initGeo.rawX2) - Math.max(0, initGeo.rawX1);
      // Skip if the band already covers almost the entire chart (no expansion occurred)
      if (initW <= 2 || initW > initPlotW * 0.78) return;

      if (window.__tvCleanOriginBandCtrl?.destroy) {
        window.__tvCleanOriginBandCtrl.destroy();
      } else {
        const old = document.getElementById("tv-clean-origin-band");
        if (old) old.remove();
      }

      const band = document.createElement("div");
      band.id = "tv-clean-origin-band";
      Object.assign(band.style, {
        position: "fixed",
        background: "rgba(91, 156, 246, 0.10)",
        borderLeft: "1px solid " + BORDER_COLOR,
        borderRight: "1px solid " + BORDER_COLOR,
        borderBottom: "2px solid rgba(91, 156, 246, 0.75)",
        boxSizing: "border-box",
        pointerEvents: "none",
        zIndex: "9999",
        opacity: "0",
        transition: "opacity 0.14s ease",
        willChange: "left, width, opacity",
      });

      let destroyed = false;
      let accelerated = false;
      let fadeTimer = null;
      let removeTimer = null;
      const createdAt = performance.now();

      const updatePosition = () => {
        if (destroyed) return;
        const geo = computeRect();
        if (!geo) {
          band.style.visibility = "hidden";
          return;
        }
        const plotW = Math.min(tableRect.width, ts.width?.() || tableRect.width);
        const cx1 = Math.max(0, geo.rawX1);
        const cx2 = Math.min(plotW, geo.rawX2);
        if (cx2 <= cx1) {
          band.style.visibility = "hidden";
          return;
        }
        band.style.visibility = "visible";
        band.style.left = (tableRect.left + cx1) + "px";
        band.style.top = tableRect.top + "px";
        band.style.width = (cx2 - cx1) + "px";
        band.style.height = Math.max(40, tableRect.height - 28) + "px";
        band.style.borderLeftColor = geo.rawX1 >= 0 ? BORDER_COLOR : "transparent";
        band.style.borderRightColor = geo.rawX2 <= plotW ? BORDER_COLOR : "transparent";
      };

      const startFade = (durationMs) => {
        if (destroyed) return;
        band.style.transition = "opacity " + (durationMs / 1000) + "s ease";
        band.style.opacity = "0";
        clearTimeout(removeTimer);
        removeTimer = setTimeout(destroy, durationMs + 40);
      };

      const onScaleChange = () => {
        if (destroyed) return;
        updatePosition();
        // Keep tracking 1:1 while accelerating fade-out to 220ms on real user zoom/pan.
        if (!accelerated && performance.now() - createdAt > 80) {
          accelerated = true;
          clearTimeout(fadeTimer);
          startFade(ACCEL_FADE_MS);
        }
      };

      const onResize = () => {
        if (destroyed) return;
        tableRect = table.getBoundingClientRect();
        updatePosition();
      };

      const signals = [];
      for (const name of ["logicalRangeChanged", "barSpacingChanged", "rightOffsetChanged"]) {
        try {
          const sig = ts[name]?.();
          if (sig && typeof sig.subscribe === "function") {
            sig.subscribe(null, onScaleChange);
            signals.push(sig);
          }
        } catch {}
      }

      const destroy = () => {
        if (destroyed) return;
        destroyed = true;
        clearTimeout(fadeTimer);
        clearTimeout(removeTimer);
        for (const sig of signals) {
          try { sig.unsubscribe?.(null, onScaleChange); } catch {}
        }
        window.removeEventListener("resize", onResize);
        band.remove();
        if (window.__tvCleanOriginBandCtrl?.destroy === destroy) {
          window.__tvCleanOriginBandCtrl = null;
        }
      };

      window.__tvCleanOriginBandCtrl = { destroy, updatePosition, fromMs: srcFromMs, toMs: srcToMs };
      updatePosition();
      document.body.appendChild(band);
      window.addEventListener("resize", onResize);
      requestAnimationFrame(() => {
        if (!destroyed) band.style.opacity = "1";
      });
      fadeTimer = setTimeout(() => startFade(FADE_MS), INITIAL_HOLD_MS);
    } catch {}
  };

  // Ported from untilt boxReadWindow: request enough range for either boxes.current or outer remembered box,
  // capped only by actual chart plot capacity so any window that fits on screen is preserved intact.
  const boxReadWindow = (boxes, targetIv, m) => {
    const tIv = String(targetIv || boxes.interval);
    if (tIv === boxes.interval) return boxes.current;
    const cur = boxes.current;
    const coarser = parseIntervalSec(tIv) > parseIntervalSec(boxes.interval);
    const outer = coarser ? boxes.zoom?.[tIv] : null;
    const center = midpoint(cur);
    const dpb = daysPerBar(tIv);
    const capacity = getPlotCapacity(m);
    const requested = Math.max(cur.toMs - cur.fromMs, outer ? outer.toMs - outer.fromMs : 0) / 2;
    const minHalf = 10 * dpb * 1.5 * DAY_MS;
    const maxHalf = (capacity / 2) * dpb * 1.6 * DAY_MS;
    const half = Math.max(minHalf, Math.min(requested, maxHalf)) + 4 * DAY_MS;
    const nowMs = Date.now();
    const toMs = Math.min(Math.ceil(center + half), nowMs);
    const fromMs = Math.min(Math.floor(center - half), toMs - DAY_MS);
    return { fromMs, toMs };
  };

  const validateRemembered = (boxes, tIv, cur, minBars, capacity, m, s, barsLoaded, firstSec, lastSec) => {
    const coarser = parseIntervalSec(tIv) > parseIntervalSec(boxes.interval);
    const remembered = coarser ? boxes.zoom?.[tIv] : null;
    if (!remembered || !Number.isFinite(remembered.fromMs) || !Number.isFinite(remembered.toMs)) return null;
    if (remembered.toMs <= remembered.fromMs) return null;
    // Must actually be wider than the current visible span
    if (remembered.toMs - remembered.fromMs < cur.toMs - cur.fromMs) return null;
    // In right-edge mode, ignore stale historical memory from an unrelated earlier date
    if (boxes.atRightEdge && remembered.toMs < cur.fromMs) return null;
    let remBars = null;
    if (barsLoaded && remembered.fromMs >= firstSec * 1000 && remembered.toMs <= lastSec * 1000) {
      const rFrom = timeMsToIndex(m, s, remembered.fromMs, "left");
      const rTo = timeMsToIndex(m, s, remembered.toMs, "left");
      if (Number.isFinite(rFrom) && Number.isFinite(rTo)) {
        remBars = Math.max(0, Math.floor(rTo) - Math.ceil(rFrom) + 1);
      }
    }
    if (remBars === null) {
      remBars = Math.round(((remembered.toMs - remembered.fromMs) / DAY_MS) / Math.max(1e-6, daysPerBar(tIv)));
    }
    if (remBars < minBars || remBars > capacity) return null;
    return { box: remembered, bars: remBars };
  };

  // Ported from untilt targetBox + projectBox, enhanced with HIG comfortable density floor:
  // Preserve boxes.current [fromMs, toMs] unchanged whenever bar count fits in [minBars, capacity].
  // When fine -> coarse would leave too few giant candles (< minBars), expand in bar-index space
  // (never distorted by overnight/weekend gaps) around the focal center or right edge.
  const resolveTargetWindow = (boxes, targetIv, m, s, isIntervalSwitch) => {
    const tIv = String(targetIv || boxes.interval);
    const cur = boxes.current;
    if (!isIntervalSwitch) {
      return { ...cur, expanded: false, targetBars: null, useIndexWindow: false, fromIdx: null, toIdx: null };
    }

    const capacity = getPlotCapacity(m);
    const minBars = getMinComfortableBars(m);
    const ts = m.timeScale?.();
    const bars = s.bars?.();
    let count = null;
    let firstSec = null;
    let lastSec = null;
    let minIdx = null;
    let maxIdx = null;
    let iFrom = null;
    let iTo = null;
    const barsLoaded = Boolean(bars && typeof bars.size === "function" && bars.size() > 0);
    if (barsLoaded) {
      const first = bars.first?.();
      const last = bars.last?.();
      firstSec = first?.value?.[0];
      lastSec = last?.value?.[0];
      minIdx = first?.index;
      maxIdx = last?.index;
      if (Number.isFinite(firstSec) && Number.isFinite(lastSec) && lastSec > firstSec) {
        const fSec = cur.fromMs / 1000;
        const tSec = cur.toMs / 1000;
        if (tSec >= firstSec && fSec <= lastSec) {
          iFrom = timeMsToIndex(m, s, cur.fromMs, "left");
          iTo = timeMsToIndex(m, s, cur.toMs, "left");
          if (Number.isFinite(iFrom) && Number.isFinite(iTo)) {
            count = Math.max(0, Math.floor(iTo) - Math.ceil(iFrom) + 1);
          }
          if (count === null) {
            const total = last.index - first.index + 1;
            count = Math.round(((Math.min(tSec, lastSec) - Math.max(fSec, firstSec)) / (lastSec - firstSec)) * total);
          }
        }
      }
    }
    const overlapLoaded =
      barsLoaded &&
      Number.isFinite(firstSec) &&
      Number.isFinite(lastSec) &&
      Number.isFinite(minIdx) &&
      Number.isFinite(maxIdx) &&
      Number.isFinite(iFrom) &&
      Number.isFinite(iTo);
    if (count === null) {
      const spanDays = (cur.toMs - cur.fromMs) / DAY_MS;
      count = Math.round(spanDays / Math.max(1e-6, daysPerBar(tIv)));
    }

    // 1. Fits within [minBars, capacity] -> preserve exact date window unchanged!
    if (count >= minBars && count <= capacity) {
      return { ...cur, expanded: false, targetBars: null, useIndexWindow: false, fromIdx: null, toIdx: null };
    }

    // 2. Too few bars (< minBars, e.g. 1m/5m -> 15m/1D) -> expand in bar-index space
    if (count < minBars) {
      const validRem = validateRemembered(boxes, tIv, cur, minBars, capacity, m, s, barsLoaded && Number.isFinite(firstSec) && Number.isFinite(lastSec), firstSec, lastSec);
      const desiredBars = validRem ? Math.min(capacity, Math.max(minBars, validRem.bars)) : minBars;

      if (overlapLoaded) {
        if (boxes.atRightEdge) {
          const fromIdx = Math.max(minIdx, maxIdx - desiredBars + 1);
          const fTime = ts?.indexToTimePoint?.(fromIdx);
          return {
            fromMs: Number.isFinite(fTime) ? fTime * 1000 : firstSec * 1000,
            toMs: cur.toMs,
            expanded: true,
            targetBars: desiredBars,
            useIndexWindow: false,
            fromIdx,
            toIdx: maxIdx,
          };
        }
        const centerIdx = (iFrom + iTo) / 2;
        const halfBars = (desiredBars - 1) / 2;
        let rawFromIdx = centerIdx - halfBars;
        let rawToIdx = centerIdx + halfBars;
        if (rawToIdx > maxIdx) {
          const shift = rawToIdx - maxIdx;
          rawToIdx = maxIdx;
          rawFromIdx -= shift;
        }
        if (rawFromIdx >= minIdx) {
          const fTime = ts?.indexToTimePoint?.(Math.floor(rawFromIdx));
          const tTime = ts?.indexToTimePoint?.(Math.ceil(rawToIdx));
          return {
            fromMs: Number.isFinite(fTime) ? fTime * 1000 : firstSec * 1000,
            toMs: Number.isFinite(tTime) ? tTime * 1000 : lastSec * 1000,
            expanded: true,
            targetBars: desiredBars,
            useIndexWindow: true,
            fromIdx: rawFromIdx,
            toIdx: rawToIdx,
          };
        }
        const missingBars = minIdx - rawFromIdx;
        const tTime = ts?.indexToTimePoint?.(Math.min(maxIdx, Math.ceil(rawToIdx)));
        return {
          fromMs: Math.floor(firstSec * 1000 - missingBars * daysPerBar(tIv) * 1.5 * DAY_MS),
          toMs: Number.isFinite(tTime) ? tTime * 1000 : lastSec * 1000,
          expanded: true,
          targetBars: desiredBars,
          useIndexWindow: false,
          fromIdx: null,
          toIdx: null,
        };
      }

      const dpb = daysPerBar(tIv);
      const minSpanMs = desiredBars * dpb * 1.42 * DAY_MS;
      const desiredSpanMs = validRem ? Math.max(validRem.box.toMs - validRem.box.fromMs, minSpanMs) : minSpanMs;
      if (boxes.atRightEdge) {
        return {
          fromMs: Math.floor(cur.toMs - desiredSpanMs),
          toMs: cur.toMs,
          expanded: true,
          targetBars: desiredBars,
          useIndexWindow: false,
          fromIdx: null,
          toIdx: null,
        };
      }
      const center = midpoint(cur);
      const half = desiredSpanMs / 2;
      return {
        fromMs: Math.floor(center - half),
        toMs: Math.ceil(center + half),
        expanded: true,
        targetBars: desiredBars,
        useIndexWindow: false,
        fromIdx: null,
        toIdx: null,
      };
    }

    // 3. Too many bars (> capacity, e.g. 1D multi-year -> 5m) -> shrink symmetrically in bar-index space
    if (overlapLoaded) {
      if (boxes.atRightEdge) {
        const fromIdx = Math.max(minIdx, maxIdx - capacity + 1);
        const fTime = ts?.indexToTimePoint?.(fromIdx);
        return {
          fromMs: Number.isFinite(fTime) ? fTime * 1000 : firstSec * 1000,
          toMs: cur.toMs,
          expanded: false,
          targetBars: capacity,
          useIndexWindow: false,
          fromIdx,
          toIdx: maxIdx,
        };
      }
      const centerIdx = (iFrom + iTo) / 2;
      const halfBars = (capacity - 1) / 2;
      let rawFromIdx = centerIdx - halfBars;
      let rawToIdx = centerIdx + halfBars;
      if (rawToIdx > maxIdx) {
        const shift = rawToIdx - maxIdx;
        rawToIdx = maxIdx;
        rawFromIdx -= shift;
      }
      if (rawFromIdx < minIdx) {
        rawFromIdx = minIdx;
        rawToIdx = Math.min(maxIdx, minIdx + capacity - 1);
      }
      const fTime = ts?.indexToTimePoint?.(Math.floor(rawFromIdx));
      const tTime = ts?.indexToTimePoint?.(Math.ceil(rawToIdx));
      return {
        fromMs: Number.isFinite(fTime) ? fTime * 1000 : firstSec * 1000,
        toMs: Number.isFinite(tTime) ? tTime * 1000 : lastSec * 1000,
        expanded: false,
        targetBars: capacity,
        useIndexWindow: true,
        fromIdx: rawFromIdx,
        toIdx: rawToIdx,
      };
    }
    const ratio = capacity / Math.max(capacity + 1, count);
    if (boxes.atRightEdge) {
      const span = (cur.toMs - cur.fromMs) * ratio;
      return {
        fromMs: Math.floor(cur.toMs - span),
        toMs: cur.toMs,
        expanded: false,
        targetBars: capacity,
        useIndexWindow: false,
        fromIdx: null,
        toIdx: null,
      };
    }
    const center = midpoint(cur);
    const half = ((cur.toMs - cur.fromMs) / 2) * ratio;
    return {
      fromMs: Math.floor(center - half),
      toMs: Math.ceil(center + half),
      expanded: false,
      targetBars: capacity,
      useIndexWindow: false,
      fromIdx: null,
      toIdx: null,
    };
  };

  // Offset between TradingView's chart-local calendar ms (used by tickMarks / gotoTime)
  // and standard UTC epoch ms (e.g. -18000000 in EST, -14400000 in EDT).
  const getChartTzOffsetMs = (m, s) => {
    try {
      const lastBar = s?.bars?.()?.last?.();
      const tm = m?.timeScale?.()?.tickMarks?.();
      if (!lastBar || !tm || typeof tm.indexToTime !== "function") return 0;
      const utcSec = lastBar.value?.[0];
      const calTime = tm.indexToTime(lastBar.index)?.getTime?.();
      if (Number.isFinite(utcSec) && Number.isFinite(calTime)) {
        return calTime - utcSec * 1000;
      }
    } catch {}
    return 0;
  };

  // Build an integer-second, past-only server TimeRange suitable for m.gotoTimeRange / loadDataTo.
  // Keeps spans >= 5d (intraday) / 7d (DWM) to avoid landing inside holiday closures, and caps
  // intraday requests at ~4,000 bars so TradingView's server accepts deep historical jumps.
  const buildServerTimeRange = (fromMs, toMs, tIv, isDwm, nowMs) => {
    const maxPastSec = Math.floor((nowMs - DAY_MS) / 1000);
    const fSec = Math.floor(fromMs / 1000);
    const tSec = Math.min(Math.ceil(toMs / 1000), maxPastSec);
    if (!Number.isFinite(fSec) || !Number.isFinite(tSec) || fSec <= 0 || tSec <= fSec) return null;
    const minRangeSec = isDwm ? 7 * 86400 : 5 * 86400;
    const maxRangeSec = isDwm
      ? 3650 * 86400
      : Math.max(minRangeSec, Math.floor(4000 * daysPerBar(tIv) * 86400));
    const midSec = Math.floor((fSec + tSec) / 2);
    const spanSec = Math.max(minRangeSec, Math.min(maxRangeSec, tSec - fSec));
    const reqToSec = Math.min(maxPastSec, Math.floor(midSec + spanSec / 2));
    const reqFromSec = Math.max(86400, reqToSec - spanSec);
    if (reqToSec <= reqFromSec || reqToSec - reqFromSec < minRangeSec || reqToSec > maxPastSec) {
      return null;
    }
    return { reqFromMs: reqFromSec * 1000, reqToMs: reqToSec * 1000 };
  };

  const scheduleGoto = (m, s, boxes, targetInterval, isIntervalSwitch) => {
    if (!boxes || !boxes.current) return;
    if (s.__tvCleanCancelGoto) s.__tvCleanCancelGoto();
    try { window.__tvCleanOriginBandCtrl?.destroy?.(); } catch {}

    const myGen = (s.__tvCleanGotoGen = (s.__tvCleanGotoGen || 0) + 1);
    let cancelled = false;
    let done = false;
    const events = s.dataEvents?.();
    const completedEv = events?.completed?.();
    const cleanup = (keepSwitching = false) => {
      if (done) return;
      done = true;
      if (!keepSwitching) cancelled = true;
      clearTimeout(timeoutId);
      try { completedEv?.unsubscribe?.(null, onCompleted); } catch {}
      if (s.__tvCleanCancelGoto === cleanup) s.__tvCleanCancelGoto = null;
      if (!keepSwitching && s.__tvCleanGotoGen === myGen) {
        clearTimeout(s.__tvCleanSwitchTimer);
        s.__tvCleanSwitching = false;
      }
    };

    const handleBoundaries = (fromMs, toMs) => {
      const bars = s.bars?.();
      const firstBar = bars?.first?.();
      const lastBar = bars?.last?.();
      const firstMs = Number.isFinite(firstBar?.value?.[0]) ? firstBar.value[0] * 1000 : null;
      const ts = m.timeScale?.();
      if (firstMs === null || !ts) return false;

      // Case 1: True EOD (entire desired window precedes earliest bar) -> avoid 2-bar giant zoom & keep boxes intact
      if (firstMs > toMs) {
        const minIdx = firstBar.index;
        const maxIdx = lastBar?.index ?? minIdx;
        if (Number.isFinite(minIdx)) {
          ts.zoomToBarsRange(minIdx, Math.min(minIdx + 120, maxIdx));
        }
        const eodType = s.endOfDataType?.();
        if (eodType === "limit") {
          showToast(\`该周期已达 TradingView 历史K线深度上限（最早至 \${fmtDate(firstMs)}），已保留 \${fmtDate(midpoint(boxes.current))} 锚点，切回更大周期将自动恢复\`);
        } else {
          showToast(\`该周期/标的最早仅至 \${fmtDate(firstMs)}（已保留 \${fmtDate(midpoint(boxes.current))} 锚点，切回有数据周期将自动恢复）\`);
        }
        return true;
      }

      // Case 2: Interval switch clampLeft (left edge precedes loaded first bar) -> shift right so candles don't squish
      if (isIntervalSwitch && firstMs > fromMs) {
        const vr = ts.visibleBarsStrictRange?.();
        const span = vr ? Math.max(20, vr.lastBar() - vr.firstBar()) : 120;
        const minIdx = firstBar.index;
        const maxIdx = lastBar?.index ?? minIdx;
        if (Number.isFinite(minIdx)) {
          ts.zoomToBarsRange(minIdx, Math.min(minIdx + span, maxIdx));
        }
      }
      return false;
    };

    const applyRightEdgeProjection = (fromMs, rightFraction, targetBars = null) => {
      const ts = m.timeScale?.();
      const bars = s.bars?.();
      if (!ts || !bars) return false;
      const firstBar = bars.first?.();
      const lastBar = bars.last?.();
      if (!firstBar || !lastBar) return false;
      const minIdx = firstBar.index;
      const lastIdx = lastBar.index;
      const capacity = getPlotCapacity(m);
      const rf = Math.max(0, Math.min(0.85, rightFraction ?? 0.1));
      let dataSlots = null;
      if (Number.isFinite(targetBars) && targetBars > 0) {
        dataSlots = Math.max(1, Math.min(lastIdx - minIdx + 1, targetBars));
      } else {
        const iFrom = timeMsToIndex(m, s, fromMs, "left");
        if (!Number.isFinite(iFrom)) return false;
        dataSlots = Math.max(1, lastIdx - Math.max(minIdx, Math.ceil(iFrom)) + 1);
      }
      const slots = Math.min(capacity, Math.max(5, dataSlots / (1 - rf)));
      const toIdx = lastIdx + Math.min(slots * rf, slots - 1.00001);
      const fromIdx = Math.max(minIdx, toIdx - slots + 1);
      ts.zoomToBarsRange(fromIdx, toIdx);
      m.lightUpdate?.();
      return true;
    };

    const applyInMemoryRange = (fromMs, toMs) => {
      const ts = m.timeScale?.();
      const bars = s.bars?.();
      if (!ts || !bars) return false;
      const firstBar = bars.first?.();
      const lastBar = bars.last?.();
      if (!firstBar || !lastBar) return false;
      const iFrom = timeMsToIndex(m, s, fromMs, "left");
      const iTo = timeMsToIndex(m, s, toMs, "left");
      if (!Number.isFinite(iFrom) || !Number.isFinite(iTo)) return false;
      const minIdx = firstBar.index;
      const maxIdx = lastBar.index;
      const left = Math.max(minIdx, Math.min(maxIdx - 1, iFrom));
      const right = Math.max(left + 1, Math.min(maxIdx, iTo));
      ts.zoomToBarsRange(left, right);
      m.lightUpdate?.();
      return true;
    };

    const runGoto = () => {
      cleanup(true);
      if (cancelled || s.__tvCleanGotoGen !== myGen) return;
      if (s.isStatusError?.() || s.bars?.()?.isEmpty?.()) {
        if (s.__tvCleanGotoGen === myGen) {
          clearTimeout(s.__tvCleanSwitchTimer);
          s.__tvCleanSwitching = false;
        }
        return;
      }

      const tIv = String(targetInterval || s.interval?.() || boxes.interval);
      const resolved = resolveTargetWindow(boxes, tIv, m, s, isIntervalSwitch);
      const { fromMs, toMs, expanded } = resolved;

      s.__tvCleanProgrammaticMove = true;
      if (!m._lastGotoTimeRange && m._lastAppliedGotoTimeRange) m._lastAppliedGotoTimeRange = null;

      const bars0 = s.bars?.();
      const firstSec0 = bars0?.first?.()?.value?.[0];
      const needMoreHistory = Number.isFinite(firstSec0) && fromMs < firstSec0 * 1000 && !s.endOfData?.();
      const inReplayNow = isReplayActive(m);
      const isDwm = Boolean(s.isDWM?.());
      const nowMs = Date.now();
      const serverRange =
        !boxes.atRightEdge &&
        !inReplayNow &&
        needMoreHistory &&
        typeof m.gotoTimeRange === "function"
          ? buildServerTimeRange(fromMs, toMs, tIv, isDwm, nowMs)
          : null;

      const applyResolvedWindow = (r) => {
        if (r.useIndexWindow && Number.isFinite(r.fromIdx) && Number.isFinite(r.toIdx)) {
          const ts = m.timeScale?.();
          if (ts) {
            ts.zoomToBarsRange(r.fromIdx, r.toIdx);
            m.lightUpdate?.();
            return true;
          }
        }
        return applyInMemoryRange(r.fromMs, r.toMs);
      };

      const isStale = () => cancelled || s.__tvCleanGotoGen !== myGen;

      const getFirstMsNow = () => {
        const fSec = s.bars?.()?.first?.()?.value?.[0];
        return Number.isFinite(fSec) ? fSec * 1000 : null;
      };

      const waitForHistoryOrEod = (targetFromMs, targetToMs, useDwm) => new Promise((resolve) => {
        const startedAt = Date.now();
        let lastFirstMs = getFirstMsNow();
        let lastProgressAt = startedAt;
        let kickCount = 0;
        let finished = false;
        const evs = s.dataEvents?.();
        const compEv = evs?.completed?.();
        const updEv = evs?.dataUpdated?.();

        const finish = (ok) => {
          if (finished) return;
          finished = true;
          clearInterval(pollTimer);
          try { compEv?.unsubscribe?.(null, check); } catch {}
          try { updEv?.unsubscribe?.(null, check); } catch {}
          resolve(ok);
        };

        const check = () => {
          if (finished) return;
          if (isStale()) return finish(false);
          const fMs = getFirstMsNow();
          if (fMs !== null && (lastFirstMs === null || fMs < lastFirstMs)) {
            lastFirstMs = fMs;
            lastProgressAt = Date.now();
          }
          if (fMs !== null && fMs <= targetFromMs) return finish(true);
          if (Boolean(s.endOfData?.())) return finish(true);
          const now = Date.now();
          if (now - startedAt >= 7000) return finish(true);
          if (
            fMs !== null &&
            fMs > targetFromMs &&
            now - lastProgressAt >= 700 &&
            s.requestMoreDataAvailable?.() &&
            kickCount < 4
          ) {
            kickCount++;
            lastProgressAt = now;
            if (typeof m.gotoTime === "function") {
              Promise.resolve(
                m.gotoTime(targetFromMs + (useDwm ? 0 : getChartTzOffsetMs(m, s)), {
                  targetPointAlignment: "left",
                  alignIfTargetPointIsVisible: true,
                  autoscaleAfterScroll: false,
                })
              ).catch(() => {});
            } else {
              try { m.timeScale?.()?.requestMoreHistoryPoints?.(2000); } catch {}
            }
          }
          if (kickCount >= 4 && now - lastProgressAt >= 1200) {
            return finish(true);
          }
        };

        try { compEv?.subscribe?.(null, check); } catch {}
        try { updEv?.subscribe?.(null, check); } catch {}
        const pollTimer = setInterval(check, 250);
        check();
      });

      const settleAfterHistoryLoad = async () => {
        if (isStale()) return { cancelled: true };
        let firstMsNow = getFirstMsNow();
        if (firstMsNow !== null && firstMsNow > fromMs && !s.endOfData?.()) {
          const ok = await waitForHistoryOrEod(fromMs, toMs, isDwm);
          if (!ok || isStale()) return { cancelled: true };
          firstMsNow = getFirstMsNow();
        }
        const lSec = s.bars?.()?.last?.()?.value?.[0];
        const lastMsNow = Number.isFinite(lSec) ? lSec * 1000 : null;
        if (firstMsNow !== null && lastMsNow !== null && firstMsNow <= toMs && lastMsNow >= fromMs) {
          const refreshed = resolveTargetWindow(boxes, tIv, m, s, isIntervalSwitch);
          applyResolvedWindow(refreshed);
          return { cancelled: false, expanded: refreshed.expanded };
        }
        return { cancelled: false, expanded: false };
      };

      const tryGotoTimeFallback = () => {
        if (typeof m.gotoTime !== "function") return settleAfterHistoryLoad();
        const targetCalMs = fromMs + (isDwm ? 0 : getChartTzOffsetMs(m, s));
        return Promise.resolve(
          m.gotoTime(targetCalMs, {
            targetPointAlignment: "left",
            alignIfTargetPointIsVisible: true,
            autoscaleAfterScroll: false,
          })
        )
          .catch((err) => {
            if (isStale() || /cancel|superseded/i.test(String(err))) return "__cancelled__";
            return null;
          })
          .then((res) => (res === "__cancelled__" ? { cancelled: true } : settleAfterHistoryLoad()));
      };

      let promise;
      if (boxes.atRightEdge && isIntervalSwitch) {
        // Live / Replay right-edge: strictly client-side zoom on loaded bars (never sends loadDataTo)
        promise = Promise.resolve(applyRightEdgeProjection(fromMs, boxes.rightFraction, resolved.targetBars))
          .then(() => ({ cancelled: isStale(), expanded }));
      } else if (!needMoreHistory) {
        // Target window is already inside loaded bars: pure client-side zoom (zero server protocol calls)
        promise = Promise.resolve(applyResolvedWindow(resolved))
          .then(() => ({ cancelled: isStale(), expanded }));
      } else if (serverRange) {
        // Deep historical jump (DWM & Intraday) via server TimeRange to bypass the 20,000-bar rolling limit
        promise = Promise.resolve(m.gotoTimeRange(serverRange.reqFromMs, serverRange.reqToMs))
          .then(() => settleAfterHistoryLoad())
          .catch((err) => {
            if (isStale() || /cancel|superseded/i.test(String(err))) return { cancelled: true };
            return tryGotoTimeFallback();
          });
      } else if (typeof m.gotoTime === "function") {
        // Safe history crawl via requestMoreHistoryPoints (Replay or recent < 24h windows)
        promise = tryGotoTimeFallback();
      } else {
        promise = settleAfterHistoryLoad();
      }

      promise.then((res) => {
        if (res?.cancelled || isStale()) return;
        const hitEod = boxes.atRightEdge && isIntervalSwitch ? false : handleBoundaries(fromMs, toMs);
        if (!hitEod && m.__tvCleanBoxes) {
          m.__tvCleanBoxes = { ...m.__tvCleanBoxes, interval: tIv };
        }
        if (!hitEod && (res?.expanded ?? expanded) && boxes.current) {
          setTimeout(() => {
            if (!isStale()) flashSourceRangeHighlight(m, boxes.current.fromMs, boxes.current.toMs);
          }, 30);
        }
      }).finally(() => {
        setTimeout(() => {
          if (s.__tvCleanGotoGen !== myGen) return;
          s.__tvCleanProgrammaticMove = false;
          clearTimeout(s.__tvCleanSwitchTimer);
          s.__tvCleanSwitching = false;
          try { s.clearGotoDateResult?.(); } catch {}
        }, 150);
      });
    };

    // Run on next microtask after completed (before browser paint, and safe from re-entrancy inside dataUpdated)
    const onCompleted = () => queueMicrotask(runGoto);
    try { completedEv?.subscribe?.(null, onCompleted, true); } catch {}
    const timeoutId = setTimeout(runGoto, 4500);
    s.__tvCleanCancelGoto = cleanup;
  };

  const armSessionGuard = (m, s, prevSession, targetSession, boxes, origSetSymbolParams) => {
    if (s.__tvCleanDisarmSession) s.__tvCleanDisarmSession();
    let settled = false;
    const events = s.dataEvents?.();
    const statusEv = s.onStatusChanged?.();
    const errEv = events?.seriesError?.();
    const symErrEv = events?.symbolError?.();
    const completedEv = events?.completed?.();

    const disarm = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { statusEv?.unsubscribe?.(null, onErrorCheck); } catch {}
      try { errEv?.unsubscribe?.(null, onError); } catch {}
      try { symErrEv?.unsubscribe?.(null, onError); } catch {}
      try { completedEv?.unsubscribe?.(null, onCompleted); } catch {}
      s.__tvCleanDisarmSession = null;
    };

    const revert = () => {
      if (settled) return;
      disarm();
      if (s.__tvCleanCancelGoto) s.__tvCleanCancelGoto();
      s.__tvCleanRevertingSession = true;
      try {
        const proxy = s.sessionIdProxyProperty?.();
        if (proxy && typeof proxy.setValue === "function") {
          proxy.setValue(prevSession);
        } else {
          origSetSymbolParams.call(s, { ...s.symbolParams(), session: prevSession });
        }
        const labelMap = { regular: "RTH", extended: "ETH", electronic: "24h", "24h": "24h" };
        const tLabel = labelMap[targetSession] || targetSession;
        const pLabel = labelMap[prevSession] || prevSession;
        showToast(\`当前历史区间无 \${tLabel} 数据，已自动保持 \${pLabel}\`);
        if (boxes) scheduleGoto(m, s, boxes, s.interval?.(), false);
      } finally {
        setTimeout(() => { s.__tvCleanRevertingSession = false; }, 0);
      }
    };

    const onError = () => revert();
    const onErrorCheck = () => {
      if (s.isStatusError?.() || s.seriesErrorMessage?.()) revert();
    };
    const onCompleted = () => {
      if (s.isStatusError?.() || s.seriesErrorMessage?.() || s.bars?.()?.isEmpty?.()) {
        revert();
      } else {
        disarm();
        if (boxes) scheduleGoto(m, s, boxes, s.interval?.(), false);
      }
    };

    try { statusEv?.subscribe?.(null, onErrorCheck); } catch {}
    try { errEv?.subscribe?.(null, onError); } catch {}
    try { symErrEv?.subscribe?.(null, onError); } catch {}
    try { completedEv?.subscribe?.(null, onCompleted, true); } catch {}
    const timer = setTimeout(disarm, 6000);
    s.__tvCleanDisarmSession = disarm;
  };

  // 1 & 2 & 4: Hook MainSeries.prototype.setSymbolParams (interval, symbol, and RTH/ETH/24h session)
  const seriesProto = Object.getPrototypeOf(series);
  if (seriesProto && typeof seriesProto.setSymbolParams === "function") {
    const origSetSymbolParams = seriesProto.setSymbolParams.__tvCleanOrig || seriesProto.setSymbolParams;
    const wrapped = function (params) {
      if (this.__tvCleanRevertingSession || !params) {
        return origSetSymbolParams.call(this, params);
      }
      let cmp = null;
      try { cmp = this.compareSymbolParams?.(params); } catch {}
      const m = this.model?.();
      const inReplay = isReplayActive(m);
      const isIntervalSwitch = Boolean(cmp?.intervalChanged);
      const isSymbolSwitch = Boolean(cmp?.symbolChanged);
      const isSessionSwitch = Boolean(cmp?.sessionChanged);
      // Interval switches preserve date span in Live, Historical, AND Bar Replay modes;
      // symbol switches only lock date when scrolled into history (not at realtime edge or during replay).
      const boxes = m && (isIntervalSwitch || (!inReplay && (isSymbolSwitch || isSessionSwitch)))
        ? getOrInitBoxes(m, isIntervalSwitch)
        : null;
      if (isSymbolSwitch && m?.__tvCleanBoxes) {
        m.__tvCleanBoxes = {
          ...m.__tvCleanBoxes,
          zoom: { [m.__tvCleanBoxes.interval]: m.__tvCleanBoxes.current },
        };
      }
      const prevSession = this.sessionId?.();
      if (isIntervalSwitch || isSymbolSwitch || isSessionSwitch) {
        this.__tvCleanSwitching = true;
        clearTimeout(this.__tvCleanSwitchTimer);
        this.__tvCleanSwitchTimer = setTimeout(() => { this.__tvCleanSwitching = false; }, 9000);
      }

      const res = origSetSymbolParams.call(this, params);

      if (m && cmp) {
        if (!inReplay && isSessionSwitch && prevSession && params.session && prevSession !== params.session) {
          armSessionGuard(m, this, prevSession, params.session, boxes, origSetSymbolParams);
        } else if ((isIntervalSwitch || (!inReplay && isSymbolSwitch)) && boxes) {
          scheduleGoto(m, this, boxes, params.interval || this.interval?.(), isIntervalSwitch);
        }
      }
      return res;
    };
    wrapped.__tvCleanWrapped = true;
    wrapped.__tvCleanOrig = origSetSymbolParams;
    seriesProto.setSymbolParams = wrapped;
  }

  // 3: Hook ChartModel.prototype.switchToRealtime (pre-seed _pendingTimeRange so replay exit jumps directly on first request)
  const modelProto = Object.getPrototypeOf(model);
  if (modelProto && typeof modelProto.switchToRealtime === "function") {
    const origSwitchToRealtime = modelProto.switchToRealtime.__tvCleanOrig || modelProto.switchToRealtime;
    const wrapped = function (...args) {
      let replayBoxes = null;
      try {
        if (isReplayActive(this) && this._mainSeries) {
          const iv = String(this._mainSeries.interval?.() || "1D");
          const bounds = readVisibleBounds(this);
          if (bounds) {
            replayBoxes = { interval: iv, current: bounds, zoom: { [iv]: bounds } };
          } else {
            const lastSec = this._mainSeries.bars?.()?.last?.()?.value?.[0];
            if (Number.isFinite(lastSec) && lastSec > 0) {
              const half = 60 * daysPerBar(iv) * DAY_MS;
              const b = { fromMs: lastSec * 1000 - half, toMs: lastSec * 1000 + half };
              replayBoxes = { interval: iv, current: b, zoom: { [iv]: b } };
            }
          }
          if (replayBoxes) {
            this.__tvCleanBoxes = replayBoxes;
          }
        }
      } catch {}
      const res = origSwitchToRealtime.apply(this, args);
      if (replayBoxes && this._mainSeries) {
        scheduleGoto(this, this._mainSeries, replayBoxes, this._mainSeries.interval?.(), false);
      }
      return res;
    };
    wrapped.__tvCleanWrapped = true;
    wrapped.__tvCleanOrig = origSwitchToRealtime;
    modelProto.switchToRealtime = wrapped;
  }

  window.__tvCleanTimeLockV19 = true;
  return "patched-now";
})()`;

// Show an RTH/ETH/24h session switcher button in the bottom-right toolbar on Daily+ timeframes too
const SESSION_BUTTON_DWM_FN = `(() => {
  if (!location.pathname.startsWith("/chart")) return "skip";
  if (window.__tvCleanSessionBtnV1) return "patched";

  const cw = window.TradingViewApi?._chartWidgetCollection?.activeChartWidget?.value?.();
  const model = cw?.model?.()?.model?.();
  const series = model?.mainSeries?.();
  if (!cw || !model || !series) return "pending";

  const SHORT_LABELS = {
    regular: "RTH",
    extended: "ETH",
    electronic: "ETH",
    "24h": "24h",
    "23h": "23h",
    premarket: "PRE",
    postmarket: "POST",
    night: "NIGHT",
  };

  const ORDER = ["regular", "extended", "24h", "23h", "premarket", "postmarket", "night"];

  const getActiveSeries = () =>
    window.TradingViewApi?._chartWidgetCollection?.activeChartWidget?.value?.()?.model?.()?.model?.()?.mainSeries?.();

  const closeMenu = () => {
    const old = document.getElementById("tv-clean-session-menu");
    if (old) old.remove();
  };

  const openMenu = (anchorBtn, s) => {
    if (document.getElementById("tv-clean-session-menu")) {
      closeMenu();
      return;
    }
    const subs = (s.symbolInfo?.()?.subsessions || []).slice();
    if (subs.length < 2) return;
    subs.sort((a, b) => {
      const ia = ORDER.indexOf(a.id);
      const ib = ORDER.indexOf(b.id);
      return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
    });

    const cur = s.sessionId?.();
    const menu = document.createElement("div");
    menu.id = "tv-clean-session-menu";
    const r = anchorBtn.getBoundingClientRect();
    Object.assign(menu.style, {
      position: "fixed",
      bottom: Math.round(window.innerHeight - r.top + 6) + "px",
      right: Math.max(8, Math.round(window.innerWidth - r.right)) + "px",
      zIndex: "999999",
      minWidth: "180px",
      background: "#1e222d",
      color: "#d1d4dc",
      border: "1px solid #363a45",
      borderRadius: "6px",
      padding: "4px 0",
      boxShadow: "0 8px 24px rgba(0,0,0,0.45)",
      fontSize: "13px",
      fontFamily: "-apple-system, BlinkMacSystemFont, Trebuchet MS, Roboto, sans-serif",
    });

    for (const sub of subs) {
      const item = document.createElement("div");
      const active = sub.id === cur;
      Object.assign(item.style, {
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: "12px",
        padding: "7px 12px",
        cursor: "pointer",
        background: active ? "rgba(41, 98, 255, 0.18)" : "transparent",
        color: active ? "#5b9cf6" : "#d1d4dc",
      });
      item.addEventListener("mouseenter", () => {
        if (!active) item.style.background = "#2a2e39";
      });
      item.addEventListener("mouseleave", () => {
        item.style.background = active ? "rgba(41, 98, 255, 0.18)" : "transparent";
      });
      const label = document.createElement("span");
      label.textContent = sub.description || sub.id;
      const badge = document.createElement("span");
      badge.textContent = SHORT_LABELS[sub.id] || sub.id;
      badge.style.opacity = "0.7";
      badge.style.fontSize = "11px";
      item.append(label, badge);
      item.addEventListener("click", (ev) => {
        ev.stopPropagation();
        closeMenu();
        try {
          const proxy = s.sessionIdProxyProperty?.();
          if (proxy && typeof proxy.setValue === "function") {
            proxy.setValue(sub.id);
          } else {
            s.setSymbolParams?.({ session: sub.id });
          }
        } catch {}
        syncButton();
      });
      menu.appendChild(item);
    }

    document.body.appendChild(menu);
    setTimeout(() => {
      const onDocClick = (e) => {
        if (!menu.contains(e.target) && e.target !== anchorBtn) {
          closeMenu();
          document.removeEventListener("mousedown", onDocClick, true);
        }
      };
      document.addEventListener("mousedown", onDocClick, true);
    }, 0);
  };

  const syncButton = () => {
    const s = getActiveSeries();
    const tzBtn = document.querySelector('[data-name="time-zone-menu"]');
    const container = tzBtn?.parentElement;
    let btn = document.getElementById("tv-clean-session-btn");
    let sep = document.getElementById("tv-clean-session-sep");

    if (!s || !tzBtn || !container) {
      btn?.remove();
      sep?.remove();
      return;
    }

    const isDwm = Boolean(s.isDWM?.());
    const subs = s.symbolInfo?.()?.subsessions || [];
    // Check if TradingView already renders a native session button in this container
    const hasNative = Array.from(container.children).some(
      (el) =>
        el.id !== "tv-clean-session-btn" &&
        el.tagName === "BUTTON" &&
        (/session/i.test(el.getAttribute("data-name") || "") ||
          /^(RTH|ETH|24H|EXT)$/i.test((el.innerText || "").trim()))
    );

    if (!isDwm || subs.length < 2 || hasNative) {
      btn?.remove();
      sep?.remove();
      closeMenu();
      return;
    }

    if (!sep) {
      sep = document.createElement("div");
      sep.id = "tv-clean-session-sep";
      Object.assign(sep.style, {
        width: "1px",
        height: "18px",
        background: "currentColor",
        opacity: "0.22",
        margin: "0 2px",
        alignSelf: "center",
        flexShrink: "0",
      });
    }

    if (!btn) {
      btn = document.createElement("button");
      btn.id = "tv-clean-session-btn";
      btn.type = "button";
      btn.title = "Session (RTH / ETH / 24h)";
      Object.assign(btn.style, {
        background: "transparent",
        border: "none",
        color: "inherit",
        cursor: "pointer",
        fontSize: "13px",
        lineHeight: "28px",
        height: "28px",
        padding: "0 8px",
        borderRadius: "4px",
        fontFamily: "inherit",
        whiteSpace: "nowrap",
      });
      btn.addEventListener("mouseenter", () => { btn.style.background = "rgba(128,128,128,0.16)"; });
      btn.addEventListener("mouseleave", () => { btn.style.background = "transparent"; });
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        const curSeries = getActiveSeries();
        if (curSeries) openMenu(btn, curSeries);
      });
    }

    const sid = s.sessionId?.() || "regular";
    btn.textContent = SHORT_LABELS[sid] || sid;

    if (sep.parentElement !== container || btn.parentElement !== container) {
      tzBtn.insertAdjacentElement("afterend", sep);
      sep.insertAdjacentElement("afterend", btn);
    }
  };

  syncButton();
  try { series.sessionIdChanged?.()?.subscribe?.(null, syncButton); } catch {}
  try { series.onIntervalChanged?.()?.subscribe?.(null, () => setTimeout(syncButton, 120)); } catch {}
  try { series.symbolResolved?.()?.subscribe?.(null, () => setTimeout(syncButton, 120)); } catch {}
  setInterval(syncButton, 1500);

  window.__tvCleanSessionBtnV1 = true;
  return "patched-now";
})()`;

// Clean chart snapshots: strip top/bottom TradingView ad/username bars, draw chart date pill on time axis,
// and replace the bottom-center "Chart image copied" toast with a tiny bottom-right checkmark.
const CLEAN_SNAPSHOT_FN = `(() => {
  if (!location.pathname.startsWith("/chart")) return "skip";
  if (window.__tvCleanSnapshotV2) return "patched";

  const col = window.TradingViewApi?._chartWidgetCollection;
  if (!col) return "pending";

  const showCornerCheck = () => {
    let el = document.getElementById("tv-clean-copy-check");
    if (!el) {
      el = document.createElement("div");
      el.id = "tv-clean-copy-check";
      el.innerHTML = '<svg width="13" height="13" viewBox="0 0 16 16" fill="none"><path d="M3 8.5L6.5 12L13 4.5" stroke="#fff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
      Object.assign(el.style, {
        position: "fixed",
        right: "10px",
        bottom: "6px",
        width: "22px",
        height: "22px",
        borderRadius: "999px",
        background: "#22ab94",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        boxShadow: "0 2px 8px rgba(0, 0, 0, 0.35)",
        zIndex: "999999",
        pointerEvents: "none",
        opacity: "0",
        transform: "scale(0.85)",
        transition: "opacity 0.16s ease, transform 0.16s ease",
      });
      document.body.appendChild(el);
    }
    el.style.opacity = "1";
    el.style.transform = "scale(1)";
    clearTimeout(el.__hideTimer);
    el.__hideTimer = setTimeout(() => {
      el.style.opacity = "0";
      el.style.transform = "scale(0.85)";
    }, 1800);
  };

  const formatChartDateLabel = () => {
    try {
      const api = window.TradingViewApi;
      const vr = api?.activeChart?.()?.getVisibleRange?.();
      if (!vr || !Number.isFinite(vr.from) || !Number.isFinite(vr.to)) return "";
      const s = col.activeChartWidget?.value?.()?.model?.()?.model?.()?.mainSeries?.();
      const firstBarSec = s?.bars?.()?.first?.()?.value?.[0];
      const lastBarSec = s?.bars?.()?.last?.()?.value?.[0];
      const fromSec = Number.isFinite(firstBarSec) ? Math.max(vr.from, firstBarSec) : vr.from;
      const toSec = Number.isFinite(lastBarSec) ? Math.min(vr.to, lastBarSec) : vr.to;
      const fmt = (sec) => new Date(sec * 1000).toISOString().slice(0, 10);
      const fromStr = fmt(fromSec);
      const toStr = fmt(Math.max(fromSec, toSec));
      if (fromStr === toStr) {
        const wk = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][new Date(toSec * 1000).getUTCDay()];
        return wk + " " + toStr;
      }
      return fromStr + " ~ " + toStr;
    } catch {
      return "";
    }
  };

  const colProto = Object.getPrototypeOf(col);
  if (colProto && typeof colProto.clientSnapshot === "function") {
    const origSnap = colProto.clientSnapshot.__tvCleanOrig || colProto.clientSnapshot;
    const wrappedSnap = async function (opts = {}) {
      const rawCanvas = await origSnap.call(this, opts);
      if (!rawCanvas || !rawCanvas.width || !rawCanvas.height) return rawCanvas;
      try {
        const dpr = Math.max(1, window.devicePixelRatio || 1);
        const topCrop = Math.round(28 * dpr);
        const bottomCrop = Math.round(59 * dpr);
        const sideCrop = Math.round(10 * dpr);
        const cropW = rawCanvas.width - sideCrop * 2;
        const cropH = rawCanvas.height - topCrop - bottomCrop;
        if (cropW <= 100 || cropH <= 100) return rawCanvas;

        const out = document.createElement("canvas");
        out.width = cropW;
        out.height = cropH;
        const ctx = out.getContext("2d");
        ctx.drawImage(rawCanvas, sideCrop, topCrop, cropW, cropH, 0, 0, cropW, cropH);

        // Draw chart historical date pill centered on the bottom time axis strip
        const dateText = formatChartDateLabel();
        if (dateText) {
          const isDark = document.documentElement.classList.contains("theme-dark");
          const fontSize = Math.round(12 * dpr);
          ctx.font = "500 " + fontSize + "px -apple-system, BlinkMacSystemFont, Trebuchet MS, Roboto, sans-serif";
          const textW = ctx.measureText(dateText).width;
          const padX = Math.round(10 * dpr);
          const pillW = Math.ceil(textW + padX * 2);
          const pillH = Math.round(22 * dpr);
          const timeAxisH = Math.round(28 * dpr);
          const pillX = Math.round((cropW - pillW) / 2);
          const pillY = cropH - timeAxisH + Math.round((timeAxisH - pillH) / 2);
          const radius = Math.round(4 * dpr);

          ctx.save();
          ctx.fillStyle = isDark ? "#363a45" : "#d1d4dc";
          ctx.beginPath();
          if (typeof ctx.roundRect === "function") {
            ctx.roundRect(pillX, pillY, pillW, pillH, radius);
          } else {
            ctx.rect(pillX, pillY, pillW, pillH);
          }
          ctx.fill();

          ctx.fillStyle = isDark ? "#e6edf3" : "#131722";
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          ctx.fillText(dateText, pillX + pillW / 2, pillY + pillH / 2 + Math.round(0.5 * dpr));
          ctx.restore();
        }
        return out;
      } catch {
        return rawCanvas;
      }
    };
    wrappedSnap.__tvCleanOrig = origSnap;
    wrappedSnap.__tvCleanWrapped = true;
    colProto.clientSnapshot = wrappedSnap;
  }

  // Intercept "Chart image copied to clipboard" toast anywhere in document.body (portal/overlap-manager/snackbar)
  const COPY_TOAST_RE = /chart image copied|image copied to clipboard/i;
  if (!window.__tvCleanCopyToastObs) {
    const hideCopyNode = (node) => {
      if (!node || node.nodeType !== 1) return;
      const txt = node.textContent || "";
      if (!COPY_TOAST_RE.test(txt)) return;
      // Find the closest toast/popup wrapper rather than hiding body or a huge container
      const target =
        node.closest?.('[role="alert"], [role="status"], [class*="toast"], [class*="snackbar"], [class*="notification"], [class*="popup"], [class*="notice"]') ||
        (node.getBoundingClientRect?.().height < 120 ? node : null);
      if (target && target !== document.body && target.id !== "overlap-manager-root") {
        target.style.setProperty("display", "none", "important");
        showCornerCheck();
      } else {
        for (const el of node.querySelectorAll?.('div, span, section') || []) {
          if (COPY_TOAST_RE.test(el.textContent || "") && el.getBoundingClientRect().height > 0 && el.getBoundingClientRect().height < 100 && el.getBoundingClientRect().width < 500) {
            const box = el.closest?.('[class*="toast"], [class*="snackbar"], [class*="notice"], [class*="wrap"], [class*="container"]') || el;
            if (box && box !== document.body && box.id !== "overlap-manager-root" && box.getBoundingClientRect().height < 120) {
              box.style.setProperty("display", "none", "important");
              showCornerCheck();
              break;
            }
          }
        }
      }
    };

    window.__tvCleanCopyToastObs = new MutationObserver((mutations) => {
      for (const m of mutations) {
        for (const n of m.addedNodes) hideCopyNode(n);
      }
    });
    window.__tvCleanCopyToastObs.observe(document.body, { childList: true, subtree: true });
  }

  window.__tvCleanSnapshotV2 = true;
  return "patched-now";
})()`;

function buildInjectExpr(cssText) {
  return `(() => {
    if (!location.hostname.endsWith("tradingview.com")) return "skip";
    if (document.readyState === "loading" || !document.head) return "loading";
    const id = ${JSON.stringify(STYLE_ID)};
    const css = ${JSON.stringify(cssText)};
    let el = document.getElementById(id);
    if (!el) {
      el = document.createElement("style");
      el.id = id;
      document.head.appendChild(el);
    }
    let status = "unchanged";
    if (el.textContent !== css) {
      el.textContent = css;
      status = "updated";
    }
    ${disablePopupDismiss ? "" : `${DISMISS_POPUPS_FN};`}
    ${disableZoomFix ? "" : `
    const zoomStatus = ${DISABLE_ZOOM_ANIMATION_FN};
    if (zoomStatus === "pending") return "pending";
    if (zoomStatus === "patched-now") status = "updated";
    `}
    ${disableTimeLock ? "" : `
    const lockStatus = ${TIME_LOCK_AND_SESSION_GUARD_FN};
    if (lockStatus === "pending") return "pending";
    if (lockStatus === "patched-now") status = "updated";
    const sessBtnStatus = ${SESSION_BUTTON_DWM_FN};
    if (sessBtnStatus === "pending") return "pending";
    if (sessBtnStatus === "patched-now") status = "updated";
    `}
    ${disableCleanSnapshot ? "" : `
    const snapStatus = ${CLEAN_SNAPSHOT_FN};
    if (snapStatus === "pending") return "pending";
    if (snapStatus === "patched-now") status = "updated";
    `}
    return status;
  })()`;
}

// Persistent per-tab CDP session so reloads (Cmd+R, tab wake/sleep, navigation) re-inject automatically
class TabSession {
  constructor(target, getCss, onClose) {
    this.id = target.id;
    this.wsUrl = target.webSocketDebuggerUrl;
    this.getCss = getCss;
    this.onClose = onClose;
    this.ws = null;
    this.reqId = 1;
    this.pending = new Map();
    this.retryTimer = null;
    this.complete = false;
    this.closed = false;
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("WS connect timeout")), 4000);
      this.ws.addEventListener("open", () => { clearTimeout(timer); resolve(); }, { once: true });
      this.ws.addEventListener("error", (e) => { clearTimeout(timer); reject(e); }, { once: true });
    });

    this.ws.addEventListener("message", (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject, timer } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(timer);
        if (msg.error) reject(new Error(JSON.stringify(msg.error)));
        else resolve(msg.result);
      } else if (
        msg.method === "Page.domContentEventFired" ||
        msg.method === "Page.loadEventFired" ||
        msg.method === "Page.navigatedWithinDocument"
      ) {
        this.complete = false;
        this.applyWithRetry(0);
      }
    });

    this.ws.addEventListener("close", () => this.dispose());
    this.ws.addEventListener("error", () => this.dispose());

    await this.send("Page.enable").catch(() => {});
  }

  send(method, params = {}) {
    if (this.closed || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error("WebSocket not open"));
    }
    const id = this.reqId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, 4000);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async applyOnce() {
    const css = this.getCss();
    if (!css) return "no-css";
    const res = await this.send("Runtime.evaluate", {
      expression: buildInjectExpr(css.text),
      returnByValue: true,
    });
    return res?.result?.value ?? "ok";
  }

  async applyWithRetry(attempt = 0) {
    if (this.closed) return "closed";
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    try {
      const status = await this.applyOnce();
      if (status === "loading" || status === "pending") {
        this.complete = false;
        if (attempt < 15) {
          this.retryTimer = setTimeout(() => this.applyWithRetry(attempt + 1), 600);
        }
        // Beyond 15 fast retries, syncTargets() keeps checking every POLL_MS until the background tab wakes up
      } else if (status === "updated" || status === "unchanged" || status === "skip") {
        this.complete = true;
        if (status === "updated") {
          console.log(`[tv-clean] Updated tab ${this.id.slice(0, 8)}`);
        }
      }
      return status;
    } catch {
      this.complete = false;
      if (attempt < 5 && !this.closed) {
        this.retryTimer = setTimeout(() => this.applyWithRetry(attempt + 1), 800);
      }
      return "error";
    }
  }

  dispose() {
    if (this.closed) return;
    this.closed = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(new Error("Session closed"));
    }
    this.pending.clear();
    try { this.ws?.close(); } catch {}
    this.onClose?.(this.id);
  }
}

async function listTvPages(port) {
  const res = await fetch(`http://127.0.0.1:${port}/json/list`);
  const targets = await res.json();
  return targets.filter(
    (t) =>
      t.type === "page" &&
      t.webSocketDebuggerUrl &&
      t.url &&
      t.url.startsWith("https://www.tradingview.com/")
  );
}

async function waitForPort(port, timeoutMs = 25000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await isPortReady(port)) return true;
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

async function launchTradingView(port) {
  if (process.platform === "darwin") {
    const opener = spawn(
      "/usr/bin/open",
      [
        "-a",
        "TradingView",
        "--args",
        `--remote-debugging-port=${port}`,
        "--remote-debugging-address=127.0.0.1",
      ],
      { stdio: "ignore" }
    );
    await new Promise((resolve) => opener.on("exit", resolve));
    return;
  }

  console.error(
    `[tv-clean] Auto-launch is built for macOS. On ${process.platform}, start TradingView with --remote-debugging-port=${port} --remote-debugging-address=127.0.0.1 and run: node tv-clean.mjs --attach --port=${port}`
  );
  process.exit(1);
}

async function main() {
  const port = Number(
    portArg?.split("=")[1] || process.env.TV_CDP_PORT || DEFAULT_CDP_PORT
  );

  const alreadyListening = await isPortReady(port);

  if (alreadyListening) {
    console.log(`[tv-clean] Attached to existing TradingView CDP on 127.0.0.1:${port}`);
  } else if (!attachMode) {
    console.log(`[tv-clean] Launching TradingView Desktop (127.0.0.1:${port})...`);
    await launchTradingView(port);
    const ready = await waitForPort(port);
    if (!ready) {
      console.error(
        `[tv-clean] Timed out waiting for 127.0.0.1:${port}. Fully quit TradingView (Cmd+Q) and try again.`
      );
      process.exit(1);
    }
  } else {
    console.error(
      `[tv-clean] No TradingView CDP found on 127.0.0.1:${port}. Launch TradingView with --remote-debugging-port=${port} first.`
    );
    process.exit(1);
  }

  let cachedCss = readCss();
  const getCss = () => cachedCss;

  if (onceMode) {
    const pages = await listTvPages(port);
    let updated = 0;
    for (const page of pages) {
      const s = new TabSession(page, getCss);
      try {
        await s.connect();
        const st = await s.applyOnce();
        if (st === "updated") updated++;
      } catch {} finally {
        s.dispose();
      }
    }
    console.log(`[tv-clean] Checked ${pages.length} tab(s), updated ${updated}.`);
    return;
  }

  const sessions = new Map(); // targetId -> TabSession

  const syncTargets = async () => {
    const pages = await listTvPages(port);
    const activeIds = new Set(pages.map((p) => p.id));

    for (const [id, session] of sessions) {
      if (!activeIds.has(id)) session.dispose();
    }

    for (const page of pages) {
      const existing = sessions.get(page.id);
      if (existing) {
        // Keep retrying background/lazy tabs once they wake up and finish mounting TradingViewApi
        if (!existing.complete && !existing.retryTimer) {
          existing.applyWithRetry(0);
        }
        continue;
      }
      const session = new TabSession(page, getCss, (id) => sessions.delete(id));
      sessions.set(page.id, session);
      try {
        await session.connect();
        await session.applyWithRetry(0);
      } catch {
        session.dispose();
      }
    }
  };

  // Hot-reload custom.css immediately on save
  let cssWatchTimer = null;
  try {
    watch(CSS_PATH, () => {
      if (cssWatchTimer) clearTimeout(cssWatchTimer);
      cssWatchTimer = setTimeout(() => {
        const next = readCss();
        if (!next || next.hash === cachedCss?.hash) return;
        cachedCss = next;
        console.log("[tv-clean] custom.css changed, pushing to all open tabs...");
        for (const session of sessions.values()) {
          session.complete = false;
          session.applyWithRetry(0);
        }
      }, 150);
    });
  } catch {}

  await syncTargets();
  console.log(`[tv-clean] Watching 127.0.0.1:${port} (${sessions.size} tab(s), CSS: ${CSS_PATH})`);

  let consecutiveErrors = 0;
  let busy = false;
  setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      await syncTargets();
      consecutiveErrors = 0;
    } catch {
      consecutiveErrors++;
      if (consecutiveErrors >= 5) {
        console.log("[tv-clean] TradingView closed, exiting.");
        for (const s of sessions.values()) s.dispose();
        process.exit(0);
      }
    } finally {
      busy = false;
    }
  }, POLL_MS);
}

main().catch((err) => {
  console.error("[tv-clean] Error:", err.message);
  process.exit(1);
});
