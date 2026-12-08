#!/usr/bin/env node
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const STYLE_ID = "tv-clean-style";
const POLL_MS = 2500;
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

// Disable chart wheel-zoom, keyboard-zoom, drag/pan inertia fling, scroll-to-realtime, and price auto-scale easing
const DISABLE_ZOOM_ANIMATION_FN = `(() => {
  if (!location.pathname.startsWith("/chart")) return "skip";
  if (window.__tvCleanAnimPatchedV2) return "patched";
  const cw = window.TradingViewApi?._chartWidgetCollection?.activeChartWidget?.value?.();
  const undoModel = cw?.model?.();
  const model = undoModel?.model?.();
  if (!cw || !undoModel || !model) return "pending";

  const cwProto = Object.getPrototypeOf(cw);
  if (cwProto && typeof cwProto._zoomOnWheel === "function") {
    cwProto._zoomOnWheel = function (e, t, i) {
      this.model().model().zoomTime(e, t, i);
    };
  }

  const pw = cw.paneWidgets?.()?.[0];
  const pwProto = pw ? Object.getPrototypeOf(pw) : null;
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

  const ts = model.timeScale?.();
  const tsProto = ts ? Object.getPrototypeOf(ts) : null;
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

  const panes = model.panes?.() || [];
  let easerPatched = false;
  for (const pane of panes) {
    const ps = pane?.defaultPriceScale?.();
    const easer = ps?.autoScaleEaser?.();
    if (easer) {
      if (!easerPatched) {
        const easerProto = Object.getPrototypeOf(easer);
        if (easerProto && typeof easerProto.offer === "function") {
          easerProto.offer = function (_cur, target) {
            this._target = null;
            this._held = null;
            this._armed = false;
            return target;
          };
          easerPatched = true;
        }
      }
      easer.finish?.();
    }
  }

  window.__tvCleanAnimPatchedV2 = true;
  return "patched-now";
})()`;

async function injectTarget(wsUrl, cssText) {
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("WS connect timeout")), 4000);
    ws.addEventListener("open", () => { clearTimeout(timer); resolve(); }, { once: true });
    ws.addEventListener("error", (e) => { clearTimeout(timer); reject(e); }, { once: true });
  });

  try {
    const expr = `(() => {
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
      if (zoomStatus === "pending") return "loading";
      if (zoomStatus === "patched-now") status = "updated";
      `}
      return status;
    })()`;

    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("CDP eval timeout")), 4000);
      ws.addEventListener("message", (ev) => {
        const msg = JSON.parse(ev.data);
        if (msg.id === 1) {
          clearTimeout(timer);
          if (msg.error) reject(new Error(JSON.stringify(msg.error)));
          else resolve(msg.result?.result?.value ?? "ok");
        }
      });
      ws.send(JSON.stringify({
        id: 1,
        method: "Runtime.evaluate",
        params: { expression: expr, returnByValue: true },
      }));
    });
  } finally {
    ws.close();
  }
}

// Track already-injected targets so we don't repeatedly open WebSockets to them
const injected = new Map(); // targetId -> `${url}|${cssHash}`

async function syncAllTabs(port, css) {
  const res = await fetch(`http://127.0.0.1:${port}/json/list`);
  const targets = await res.json();
  const pages = targets.filter(
    (t) =>
      t.type === "page" &&
      t.webSocketDebuggerUrl &&
      t.url &&
      t.url.startsWith("https://www.tradingview.com/")
  );

  const activeIds = new Set(pages.map((p) => p.id));
  for (const id of injected.keys()) {
    if (!activeIds.has(id)) injected.delete(id);
  }

  let updated = 0;
  for (const page of pages) {
    const sig = `${page.url}|${css.hash}`;
    if (!onceMode && injected.get(page.id) === sig) continue;
    try {
      const status = await injectTarget(page.webSocketDebuggerUrl, css.text);
      if (status !== "loading") {
        injected.set(page.id, sig);
        if (status === "updated") updated++;
      }
    } catch {
      // Tab may still be initializing; retry on next poll
    }
  }
  return { total: pages.length, updated };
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

  const runOnce = async () => {
    const css = readCss();
    if (!css) return;
    const { total, updated } = await syncAllTabs(port, css);
    if (updated > 0 || onceMode) {
      console.log(`[tv-clean] Checked ${total} tab(s), updated ${updated}.`);
    }
  };

  await runOnce();
  if (onceMode) return;

  console.log(`[tv-clean] Watching 127.0.0.1:${port} (CSS: ${CSS_PATH})`);
  let consecutiveErrors = 0;
  let busy = false;
  setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      await runOnce();
      consecutiveErrors = 0;
    } catch {
      consecutiveErrors++;
      if (consecutiveErrors >= 5) {
        console.log("[tv-clean] TradingView closed, exiting.");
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
