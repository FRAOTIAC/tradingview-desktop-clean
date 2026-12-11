# tradingview-desktop-clean

English | [中文](README.zh-CN.md)

A lightweight, zero-dependency launcher for **TradingView Desktop** that cleans up promotional clutter, removes chart zoom/drag animations, and locks historical chart time across switches via local CDP — **without modifying `app.asar` or breaking app signatures**.

## What It Does

- **Hides promotional clutter**: Top-right upgrade/sale button (`Black Friday`, `Cyber Monday`, `Upgrade`, etc.) and the legend `Indicative data / Get primary feed` badge (keeps `Open / Closed` market status).
- **Auto-dismisses promo popups**: Automatically closes `Go Pro` interstitials and seasonal sale modals/toasts while preserving broker order notifications.
- **Disables chart zoom & drag animations**: Removes smooth wheel-zoom easing, keyboard zoom transitions, drag/pan inertia fling, scroll-to-realtime glide, and vertical price-scale auto-scale easing for instant, snappy navigation.
- **Historical time-anchor lock & session controls**: Keeps your chart at the current historical range on the first request when switching timeframes, switching symbols, or exiting Bar Replay (stays at realtime when viewing the latest bar). Preserves your anchor if a symbol/intraday timeframe hits its earliest data limit, keeps the `RTH / ETH / 24h` switcher visible on Daily+ timeframes, and auto-reverts session switches if historical session data is unavailable.
- **Clean chart snapshots**: Strips the top username/timestamp header and bottom TradingView logo bar from copied/saved snapshots, stamps the chart's visible date range cleanly on the time axis, and replaces the bottom-center copy toast with a subtle bottom-right checkmark.
- **Survives updates & reloads**: Never touches `/Applications/TradingView.app`. Uses persistent per-tab CDP sessions (survives `Cmd + R` and tab wake) with zero npm dependencies (Node.js built-in `fetch` and `WebSocket`).

## Quick Start (macOS)

**Requirements**: macOS, [TradingView Desktop](https://www.tradingview.com/desktop/), and Node.js `>= 22`.

```bash
git clone https://github.com/FRAOTIAC/tradingview-desktop-clean.git
cd tradingview-desktop-clean
./scripts/install-macos.sh
```

> Add `--desktop` (`./scripts/install-macos.sh --desktop`) if you also want a Desktop shortcut with the TradingView icon.

**Daily usage**:
1. Quit TradingView (`Cmd + Q`) if it is already running.
2. Launch **TradingView Clean** from Spotlight or `/Applications` (no Terminal window pops up).

### Run Without Installing

```bash
node tv-clean.mjs
```

### Customize Hidden Elements

Edit [custom.css](custom.css) and save — changes hot-reload to all open tabs immediately without restarting TradingView.

## Options

```bash
node tv-clean.mjs --help
```

| Flag | Description |
| --- | --- |
| `--port=9222` | Local CDP port on `127.0.0.1` (default `9222`, shared with `tradingview-mcp`, or set `TV_CDP_PORT`) |
| `--css=<path>` | Use a custom CSS file path |
| `--attach` | Attach to an already running TradingView Desktop instance |
| `--once` | Inject once into all open tabs and exit |
| `--no-zoom-fix` | Keep TradingView's default smooth zoom & drag animations |
| `--no-time-lock` | Disable historical time-anchor lock & RTH/ETH/24h error fallback |
| `--no-clean-snapshot` | Keep TradingView's default snapshot header/footer & copy toast |
| `--no-popup-dismiss` | Disable automatic closing of Go Pro / sale popups |

### Windows / Linux

Launch TradingView Desktop with `--remote-debugging-port=9222 --remote-debugging-address=127.0.0.1`, then run:

```bash
node tv-clean.mjs --attach --port=9222
```

## Uninstall (macOS)

```bash
./scripts/uninstall-macos.sh
```

## Notes & Security

- **Local debugging port**: This tool starts TradingView Desktop with `--remote-debugging-port` bound to `127.0.0.1`. Any local process on your machine can connect to a local CDP port; consider this if you connect a live broker account.
- **Scope**: Only adjusts client-side presentation and animation behavior on your own device. Does not modify TradingView binaries, unlock paid features, or alter market data feeds.
- **Bottom-left TV watermark**: Drawn on the chart `<canvas>` in current versions of TradingView Desktop, so pure CSS cannot hide it.

## Credits

- [Tradingview Plan Upgrade Interstitial Pop Ups](https://greasyfork.org/en/scripts/519311-tradingview-plan-upgrade-interstitial-pop-ups-desktop-and-mobile) by Konf — popup & holiday sale auto-dismiss selectors.
- [pinatq/larp-tradingview](https://github.com/pinatq/larp-tradingview) — non-invasive macOS TradingView Desktop CDP injection approach.
- [tradesdontlie/tradingview-mcp](https://github.com/tradesdontlie/tradingview-mcp) — TradingView Desktop `127.0.0.1:9222` CDP convention (coexists seamlessly on the same port).

## License

[MIT](LICENSE)
