---
title: 这是什么
description: 在手机或其他设备上操控电脑里的编程 Agent。
pageClass: pf-intro
---

# 这是什么

<p class="pf-lede">在手机上操控电脑里的编程 Agent。Codex、Claude、Grok 继续在电脑上跑。配对一次之后，手机、平板或另一台电脑打开 Pairfob，接上的是<strong>同一批真实会话</strong>。会话在 <a href="https://herdr.dev">Herdr</a> 里运行。</p>

<IntroPath></IntroPath>

<div class="pf-claims">
  <article>
    <p class="pf-claim-t">同一块屏幕</p>
    <p>手机上点的确认、打的字、开的分屏，电脑上立刻就是；反过来也一样。</p>
  </article>
  <article>
    <p class="pf-claim-t">出门不用同步</p>
    <p>Agent 一直在电脑上跑。打开手机就是那个会话。坐回工位不需要「同步回桌面」，也不用关掉远程窗口。</p>
  </article>
  <article>
    <p class="pf-claim-t">电脑做得到的才画</p>
    <p>新建、分屏、worktree、自动 / 控制 / 终端 / 对话，都以电脑当时为准。做不到的，手机上不会出现，也不会假装成功。</p>
  </article>
  <article>
    <p class="pf-claim-t">不开端口，能直连就直连</p>
    <p>电脑自己连出去，不绑 Tailscale，不把 Herdr 暴露到公网。手机和电脑优先直连（P2P），会话不经过 pairfob.com；连不上才走中转。两条路内容都是加密的。</p>
  </article>
</div>

## 和这些不是一回事

<div class="pf-vs">
  <div class="pf-vs-head">
    <span>它不是</span>
    <span aria-hidden="true"></span>
    <span>实际是</span>
  </div>
  <div class="pf-vs-row">
    <p class="pf-vs-not" data-not="不是">浏览器里再开一个终端</p>
    <span class="pf-vs-arrow" aria-hidden="true">→</span>
    <p class="pf-vs-is">打开电脑上已经在跑的会话</p>
  </div>
  <div class="pf-vs-row">
    <p class="pf-vs-not" data-not="不是">纯 VNC 投屏</p>
    <span class="pf-vs-arrow" aria-hidden="true">→</span>
    <p class="pf-vs-is">直接接管活着的会话；macOS 还支持按需开启的 P2P 远程桌面</p>
  </div>
  <div class="pf-vs-row">
    <p class="pf-vs-not" data-not="不是">把 agent 搬到云上</p>
    <span class="pf-vs-arrow" aria-hidden="true">→</span>
    <p class="pf-vs-is">agent 仍在你电脑上跑</p>
  </div>
  <div class="pf-vs-row">
    <p class="pf-vs-not" data-not="不是">精简版手机专用 agent</p>
    <span class="pf-vs-arrow" aria-hidden="true">→</span>
    <p class="pf-vs-is">电脑当时能做的，手机上也能做</p>
  </div>
  <div class="pf-vs-row">
    <p class="pf-vs-not" data-not="不是">账号登录</p>
    <span class="pf-vs-arrow" aria-hidden="true">→</span>
    <p class="pf-vs-is">配对是授权，凭证只在这台浏览器里</p>
  </div>
  <div class="pf-vs-row">
    <p class="pf-vs-not" data-not="不是">VPN / Tailscale</p>
    <span class="pf-vs-arrow" aria-hidden="true">→</span>
    <p class="pf-vs-is">电脑主动连出去，家里不用开端口</p>
  </div>
</div>

更展开一点见 [同一块屏幕](/zh/model)。

## 适合谁

希望在手机上操控 macOS 或 Linux 电脑里的编程 Agent，并且：

- 离开工位时用手机接着写、在终端里确认、看 diff、开 worktree
- 坐回来什么都不用同步
- 家里路由器不用做端口转发，也不想为这个去绑远程网络

目前支持 **macOS 和 Linux**。Windows 还不能装 `pairfob`。

## 最短路径

<ol class="pf-track">
<li><p>macOS 或 Linux 电脑保持唤醒并联网；agent 在这里的 Herdr 0.8+ 里运行</p></li>
<li><p><a href="./install">安装</a> <code>pairfob</code>：<code>curl -fsSL https://pairfob.com/install.sh | sh</code>；缺少 Herdr 时，安装脚本会自动补齐最新稳定版</p></li>
<li><p>电脑执行 <code>pairfob pair</code>，另一台设备打开 <a href="/pair">pairfob.com/pair</a></p></li>
<li><p>手机扫码后，在电脑终端按一次 Enter 确认</p></li>
</ol>

配对后可以创建终端会话。使用 AI Agent 前，请先在电脑上另行安装并登录对应 Agent；Pairfob 不会代为安装或配置其账号。无需注册 Pairfob 账号，也可以在本机浏览器配对使用。

然后看 [开始使用](/zh/start)、[配对](/zh/pair)、[出门和回来](/zh/continue)。卡住了先看 [常见问题](/zh/faq) 和 [排查](/zh/troubleshoot)。
