---
title: What it is
description: Control the coding agents on your computer from your phone or another device.
pageClass: pf-intro
---

# What it is

<p class="pf-lede">Control the coding agents on your computer from your phone. Codex, Claude, and Grok keep running on the computer. After pairing once, a phone, tablet, or another computer opens Pairfob and attaches to <strong>the same live sessions</strong>. Sessions run in <a href="https://herdr.dev">Herdr</a>.</p>

<IntroPath></IntroPath>

<div class="pf-claims">
  <article>
    <p class="pf-claim-t">The same screen</p>
    <p>Confirms, keystrokes, and splits on the phone land on the computer immediately — and the other way around.</p>
  </article>
  <article>
    <p class="pf-claim-t">Leave without a sync step</p>
    <p>Agents keep running on the computer. Opening the phone is that session. Sitting down again does not need “sync back to the desktop” or tearing down a remote window.</p>
  </article>
  <article>
    <p class="pf-claim-t">Only what the computer can do</p>
    <p>New conversations, splits, worktrees, and Auto / Control / Terminal / Chat follow the computer. If it cannot do it, the phone does not draw it and does not pretend it succeeded.</p>
  </article>
  <article>
    <p class="pf-claim-t">No inbound ports, direct when possible</p>
    <p>The computer dials out. No Tailscale. Herdr is not exposed to the public internet. Phone and computer connect directly (P2P) when they can, so the session skips pairfob.com; otherwise it goes through the relay. Either way it is encrypted.</p>
  </article>
</div>

## What it is not

<div class="pf-vs">
  <div class="pf-vs-head">
    <span>Not this</span>
    <span aria-hidden="true"></span>
    <span>What it is</span>
  </div>
  <div class="pf-vs-row">
    <p class="pf-vs-not" data-not="Not">Another terminal in the browser</p>
    <span class="pf-vs-arrow" aria-hidden="true">→</span>
    <p class="pf-vs-is">Opens the session already running on the computer</p>
  </div>
  <div class="pf-vs-row">
    <p class="pf-vs-not" data-not="Not">VNC-only screen sharing</p>
    <span class="pf-vs-arrow" aria-hidden="true">→</span>
    <p class="pf-vs-is">Attaches directly to live sessions, with opt-in macOS P2P remote desktop when you need the whole screen</p>
  </div>
  <div class="pf-vs-row">
    <p class="pf-vs-not" data-not="Not">Agents moved into the cloud</p>
    <span class="pf-vs-arrow" aria-hidden="true">→</span>
    <p class="pf-vs-is">Agents still run on your computer</p>
  </div>
  <div class="pf-vs-row">
    <p class="pf-vs-not" data-not="Not">A cut-down mobile agent</p>
    <span class="pf-vs-arrow" aria-hidden="true">→</span>
    <p class="pf-vs-is">What the computer can do is what the phone can do</p>
  </div>
  <div class="pf-vs-row">
    <p class="pf-vs-not" data-not="Not">An account login</p>
    <span class="pf-vs-arrow" aria-hidden="true">→</span>
    <p class="pf-vs-is">Pairing is authorization; the credential stays in this browser</p>
  </div>
  <div class="pf-vs-row">
    <p class="pf-vs-not" data-not="Not">A VPN / Tailscale</p>
    <span class="pf-vs-arrow" aria-hidden="true">→</span>
    <p class="pf-vs-is">The computer dials out; you do not open ports at home</p>
  </div>
</div>

A bit more: [The same screen](/model).

## Who it is for

You want to control the coding agents on a macOS or Linux computer from your phone and:

- Keep typing, confirm in the terminal, read diffs, and open worktrees from the phone after you leave the desk
- Sit back down with nothing to merge
- Skip port forwarding and extra overlay networks just for this

**macOS and Linux** are supported. Windows cannot host `pairfob` yet.

## Shortest path

<ol class="pf-track">
<li><p>Keep a macOS or Linux computer awake and online; Herdr 0.8+ runs the agents here</p></li>
<li><p><a href="./install">Install</a> <code>pairfob</code> with <code>curl -fsSL https://pairfob.com/install.sh | sh</code>; if Herdr is missing, the installer adds its latest stable release automatically</p></li>
<li><p>Run <code>pairfob pair</code> on the computer; open <a href="/pair">pairfob.com/pair</a> on the other device</p></li>
<li><p>After the other device scans, press Enter once on the computer</p></li>
</ol>

After pairing, you can create a Terminal session. To use an AI agent, install and sign in to it separately on the computer; Pairfob does not install agents or configure their accounts. No Pairfob account is required, and you can also pair a browser on the host itself.

Then read [Get started](/start), [Pairing](/pair), and [Leave and return](/continue). If something sticks, see [FAQ](/faq) and [Troubleshooting](/troubleshoot).
