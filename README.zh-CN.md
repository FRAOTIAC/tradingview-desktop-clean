# tradingview-desktop-clean

[English](README.md) | 中文

面向 **TradingView Desktop** 的轻量级、零依赖启动工具。通过本地 CDP 净化推广界面、关闭新版图表缩放与拖动动画，并在切标的/切周期/退回放时锁定历史时间——**不修改 `app.asar`、不破坏客户端签名、不怕官方自动更新**。

## 功能

- **隐藏推广与干扰元素**：隐藏右上角推广/升级按钮（`Black Friday`、`Cyber Monday`、`Upgrade` 等）以及图例区的 `Indicative data / Get primary feed` 提示（保留 `Open / Closed` 市场状态）。
- **自动关闭促销弹窗**：自动点掉 `Go Pro` 升级拦截框与各类节日大促弹窗/提示，同时**保留券商下单通知**。
- **关闭图表缩放与拖动动画**：移除滚轮/触控板缩放缓动、快捷键缩放补间、鼠标拖动惯性滑行（fling）、回最新 K 线平滑滚动与纵轴价格自动缩放缓动，恢复即刻响应的干脆手感。
- **历史时间锚点与时段切换增强**：翻看历史时，切周期、切标的或退出 Bar Replay 直接在首包请求拉取对应历史区间，不再先跳回今天再二次跳转（处于最新实时位置时不干预）；若目标标的/分钟线历史深度不足则保留原锚点并提示，切回有数据周期自动恢复；在日线及以上周期同样显示右下角 `RTH / ETH / 24h` 切换按钮，遇历史无数据自动回退原时段。
- **纯净图表截图**：自动裁掉截图顶部的用户名/广告栏与底部 TradingView 水印栏，在时间轴居中印上图表真实日期区间，并将遮挡底栏的“已复制截图”弹窗替换为右下角不挡图的绿色对勾 `✓`。
- **零依赖、抗更新与刷新**：不触碰 `/Applications/TradingView.app`，每标签页维持轻量 CDP 会话（`Cmd + R` 刷新或休眠唤醒后自动重注入），仅使用 Node.js 内置 `fetch` 与 `WebSocket`。

## 快速开始（macOS）

**环境要求**：macOS、[TradingView Desktop](https://www.tradingview.com/desktop/)、Node.js `>= 22`。

```bash
git clone https://github.com/FRAOTIAC/tradingview-desktop-clean.git
cd tradingview-desktop-clean
./scripts/install-macos.sh
```

> 如果想顺便在桌面生成原版图标的快捷方式，加上 `--desktop`：`./scripts/install-macos.sh --desktop`

**日常使用**：
1. 先按 `Cmd + Q` 完全退出正在运行的 TradingView。
2. 从 Spotlight（聚焦搜索）或「应用程序」打开 **TradingView Clean**（无终端黑窗，图标与原版一致）。

### 免安装直接运行

```bash
node tv-clean.mjs
```

### 自定义隐藏规则

直接编辑 [custom.css](custom.css) 并保存，改动会立即热更新到所有已打开的标签页，无需重启客户端。

## 命令行参数

```bash
node tv-clean.mjs --help
```

| 参数 | 说明 |
| --- | --- |
| `--port=9222` | 指定 `127.0.0.1` 本地调试端口（默认 `9222`，可与 `tradingview-mcp` 共存；也可通过 `TV_CDP_PORT` 设置） |
| `--css=<path>` | 指定自定义 CSS 文件路径 |
| `--attach` | 附着到已带调试端口运行的 TradingView 实例 |
| `--once` | 仅对当前已打开标签页注入一次后退出 |
| `--no-zoom-fix` | 保留 TradingView 默认的缩放与拖动惯性动画 |
| `--no-time-lock` | 关闭历史时间锚点保持与 RTH/ETH/24h 防报错回退 |
| `--no-clean-snapshot` | 保留 TradingView 原版截图上下栏与底部居中提示弹窗 |
| `--no-popup-dismiss` | 关闭 Go Pro / 节日促销弹窗自动点击 |

### Windows / Linux

先带参数 `--remote-debugging-port=9222 --remote-debugging-address=127.0.0.1` 启动 TradingView Desktop，然后运行：

```bash
node tv-clean.mjs --attach --port=9222
```

## 卸载（macOS）

```bash
./scripts/uninstall-macos.sh
```

## 说明与安全提示

- **本地调试端口**：本工具仅在 `127.0.0.1` 监听远程调试端口，但本机其他进程理论上也能访问该端口；如连接实盘券商账户，请自行评估本机安全环境。
- **定位说明**：仅用于个人本地界面精简与关闭前端动画，不修改客户端二进制文件、不绕过任何付费订阅或数据源限制。
- **左下角 TV 水印**：新版 TradingView Desktop 的主图左下角标志直接绘制在 `<canvas>` 中，纯 CSS 无法移除。

## 致谢与参考

- [Tradingview Plan Upgrade Interstitial Pop Ups](https://greasyfork.org/en/scripts/519311-tradingview-plan-upgrade-interstitial-pop-ups-desktop-and-mobile)（Konf）— 参考了 Go Pro 与各类节日促销弹窗的自动关闭规则。
- [pinatq/larp-tradingview](https://github.com/pinatq/larp-tradingview) — 参考了 macOS 下通过本地 CDP 无侵入注入 TradingView Desktop 的思路。
- [tradesdontlie/tradingview-mcp](https://github.com/tradesdontlie/tradingview-mcp) — 沿用 `127.0.0.1:9222` 调试端口约定，两者可共享端口同时运行。

## 开源协议

[MIT](LICENSE)
