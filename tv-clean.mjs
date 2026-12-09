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
  --no-popup-dismiss   Disable automatic dismissal of Go Pro / holiday sale popups
  -h, --help           Show this help message`);
  process.exit(0);
}

const attachMode = args.includes("--attach");
const onceMode = args.includes("--once");
const disableZoomFix = args.includes("--no-zoom-fix");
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
  if (window.__tvCleanObserver) return;
  const SALE_RE = /black friday|cyber monday|easter sale|independence day sale|flash sale|valentine.{0,3}s day sale|end of summer sale|^the leap(\\W|$)/i;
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
    for (const title of document.querySelectorAll('div[class*="header-"] > p[class*="title-"]')) {
      if (SALE_RE.test(title.textContent || "")) {
        const popup = title.closest('div[class*="toastGroup-"]');
        const btn = popup?.querySelector('div[class*="closeButton-"] > button, button[aria-label="Close"]');
        if (btn) btn.click();
      }
    }
  };

  scan();
  let timer = null;
  window.__tvCleanObserver = new MutationObserver(() => {
    if (timer) return;
    timer = setTimeout(() => { timer = null; scan(); }, 250);
  });
  window.__tvCleanObserver.observe(document.documentElement, { childList: true, subtree: true });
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
      if ((status === "loading" || status === "pending") && attempt < 40) {
        this.retryTimer = setTimeout(() => this.applyWithRetry(attempt + 1), 600);
      } else if (status === "updated") {
        console.log(`[tv-clean] Updated tab ${this.id.slice(0, 8)}`);
      }
      return status;
    } catch {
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
      if (sessions.has(page.id)) continue;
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
