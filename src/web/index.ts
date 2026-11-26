// Web client entry (M2-D): same UI components as the Electron renderer,
// different transport. The server's RemoteServer serves this bundle from
// dist/web and the WebSocketTransport carries the session stream.
//
// R-M3 (WBS-R3-A): the SAME bundle is also hosted by the relay. Boot probes
// /health — 'trelay' service → relay mode (gate reads #S=/#T= fragments or
// manual sub-code+token entry, transport runs join+first-frame-auth);
// otherwise the original LAN cookie flow is untouched.
import '../renderer/style.css';
import '@xterm/xterm/css/xterm.css';
// Web-only：Nerd Font 图标字形嵌入（手机/浏览器无系统 Nerd Font）。
import './nerd-font.css';
import { setTransport, getTransport } from '../renderer/transport';
import { WebSocketTransport } from '../renderer/transport/webSocketTransport';
import { TerminalApp } from '../renderer/terminalApp';
import { mountSoftKeys } from './softKeys';
import { RelayGate, parseRelayHash, pageServedByRelay, RelayCreds } from './relayGate';
import { t, detectLocale } from '../shared/i18n';

const locale = detectLocale(navigator.language);

function wsUrl(): string {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}/ws`;
}

function relayWsUrl(): string {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}/join`;
}

window.onerror = (msg, src, line, col, err) => {
  console.error('[Ternimal/Web] Uncaught error:', msg, src, line, col, err);
};

window.addEventListener('unhandledrejection', (e) => {
  console.error('[Ternimal/Web] Unhandled promise rejection:', e);
});

document.addEventListener('DOMContentLoaded', () => {
  const root = document.getElementById('app');
  if (!root) return;
  void boot(root);
});

async function boot(root: HTMLElement): Promise<void> {
  // 等 Nerd Font 图标字形加载完成再挂终端：xterm.js WebGL 渲染器在
  // open() 时缓存字形，字体未就绪会缓存 fallback(tofu) 且加载后不重绘。
  // 注意：load(font) 不带 text 时 Chrome 不触发下载（状态停在 unloaded），
  // Promise 也立即 resolve——必须带 text（覆盖图标区码点）强制加载，
  // 再轮询状态到 loaded。用 while 而非 for（terser 同名重命名曾致白屏）。
  try {
    document.fonts.load("14px 'JetBrainsMono Nerd Font Mono'", '\uE0B0\uE0B1\uE0B2\uE0B3\uF126\uF015');
    const fontDeadline = Date.now() + 20_000;
    while (Date.now() < fontDeadline) {
      const nerdFont = Array.from(document.fonts as unknown as FontFace[]).find(
        (f) => f.family.includes('Nerd')
      );
      if (nerdFont?.status === 'loaded') break;
      await new Promise((r) => setTimeout(r, 100));
    }
  } catch {
    /* 字体不可用:不阻塞 */
  }
  if (!(await pageServedByRelay())) {
    // LAN host mode — pre-existing behavior, cookie auth via /login.
    setTransport(new WebSocketTransport(wsUrl()));
    mountApp(root);
    return;
  }

  // Relay mode (TC-R3-01 zero-config / TC-R3-02 manual fallback).
  const gate = new RelayGate();
  let app: TerminalApp | null = null;
  let everReady = false;

  let currentTransport: WebSocketTransport | null = null;
  const startWith = (creds: RelayCreds): void => {
    // P0：换凭据重试前掐掉旧 transport——否则旧连接的 denied/关闭事件
    // 会继续打到 gate，把用户正在输入的新凭据卡片顶掉。
    currentTransport?.dispose();
    const transport = new WebSocketTransport(relayWsUrl(), { relay: creds });
    currentTransport = transport;
    setTransport(transport);
    transport.onRelayState((state) => {
      switch (state) {
        case 'ready':
          gate.hide();
          if (!app) app = mountApp(root);
          everReady = true;
          break;
        case 'denied':
          gate.showCard(startWith, t(locale, 'relay.gate.denied'));
          break;
        case 'revoked':
          gate.showCard(startWith, t(locale, 'relay.gate.revoked'));
          break;
        case 'connecting':
          // After a drop the terminal stays rendered — banner, not overlay.
          if (everReady) gate.showReconnectingBanner();
          break;
      }
    });
  };

  const creds = parseRelayHash(window.location.hash);
  if (creds) {
    // 产品决策（2026-09-16，业主拍板）：完整 URL 常驻地址栏——用户点收藏
    // 即存下 #S=&T= 全链，书签/刷新/多标签页天然可用；凭据零落盘（URL
    // 是唯一载体，由用户自行收藏与保管）。代价（已知悉并接受）：地址栏
    // 截屏/复制链接/浏览器历史会含令牌。缓解：片段不达服务器日志（# 不
    // 上行）；子码可吊销；分享令牌可轮换。不写 sessionStorage、不
    // replaceState——任何形式的凭据存储/改写都违背本决策。
    gate.showConnecting();
    startWith(creds);
  } else {
    // 无片段（用户手清了地址/直达根路径）：URL 里没有凭据，也没有任何
    // 存储可复原——重新扫码或手输。
    gate.showCard(startWith, t(locale, 'relay.gate.badFragment'));
  }
}

function mountApp(root: HTMLElement): TerminalApp {
  try {
    const app = new TerminalApp(root);
    // Soft keyboard (Ctrl/Alt/Shift combos + Esc/Tab) — web only.
    mountSoftKeys(app);
    // Follow mode (web viewers): attached sessions keep their geometry —
    // phone rotation/keyboard-open become pure display changes. Tabs this
    // client creates still own theirs; per-tab opt-in via the adapt chip.
    app.setFollowMode(true);
    mountAdaptChip(app, locale);
    return app;
  } catch (err) {
    console.error('[Ternimal/Web] Failed to create TerminalApp:', err);
    // P3：textContent 而非 innerHTML——错误消息是动态串。
    const pre = document.createElement('pre');
    pre.style.cssText = 'color:red;padding:20px;';
    pre.textContent = 'Error: ' + err;
    document.body.replaceChildren(pre);
    throw err;
  }
}

/**
 * 「适配本机宽度」chip（web only）：显示当前标签几何归属，点击切换。
 * 跟随=只影响本机视图；适配=本端接管会话尺寸（last-writer-wins）。
 */
function mountAdaptChip(app: TerminalApp, locale: ReturnType<typeof detectLocale>): void {
  const chip = document.createElement('button');
  chip.type = 'button';
  chip.className = 'web-adapt-chip';
  chip.style.display = 'none';
  const refresh = (): void => {
    const id = app.getActiveTabId();
    if (!id) {
      chip.style.display = 'none';
      return;
    }
    const owning = app.isGeometryOwner(id);
    chip.style.display = '';
    chip.classList.toggle('owning', owning);
    chip.textContent = owning
      ? t(locale, 'web.adapt.on')
      : t(locale, 'web.adapt.off');
    chip.title = t(locale, 'web.adapt.hint');
  };
  chip.addEventListener('click', () => {
    // 手动开关（无自动接管）：适配=以本端尺寸接管会话（force 夺回，
    // last-writer-wins）；跟随=释放回桌面。状态只随手动点击与服务端
    // 所有权广播（applyServerGeometry）变化。
    const id = app.getActiveTabId();
    if (!id) return;
    const transport = getTransport() as WebSocketTransport;
    if (app.isGeometryOwner(id)) transport.releaseGeometry?.(id);
    else transport.claimGeometry?.(id, true);
  });
  document.body.appendChild(chip);
  // 初次挂载 + 每次标签切换后刷新
  setTimeout(refresh, 400);
  setInterval(refresh, 1500);
}
