---
title: 多台设备
description: 再配对一台就再扫一次码。设置里可以解除其他设备；电脑上也可以 forget。
---

# 多台设备

电脑是一头。手机、平板、另一台电脑的浏览器都可以配对上来，连着同一群会话。每台设备各自持有凭证，不能靠「导出浏览器数据」来克隆。

## 再加一台

电脑上再执行：

```sh
pairfob pair
```

用**新设备**扫这次的码（或手输这次打印的 14 位）。不要让旧设备再扫一次——旧设备已经配过，再扫是在开一条新授权，而且会作废别人正在扫的码。

日常几部手机足够。连满时新设备会失败，需要先 `forget` 一台。

## 看谁连着

```sh
pairfob list
```

```
1  iPhone  connected
2  Android 手机  2 hours ago

Unpair one: pairfob forget 1
```

`connected` 表示这台设备此刻正保持着会话；其他行显示的是上次连接距今多久。

还没有设备时会提示 `Nothing paired yet. Pair one: pairfob pair`。

手机设置页也会列出已配对设备：当前设备标成「这台设备」，其他设备显示在线或离线。已解除的不会再出现在名单里。

## 解除

手机 **设置** 里点电脑卡片，**已配对设备** 里，其他设备有 **解除**。确认后那台设备立即断开，需要重新配对。同一页最下面的 **解除这台设备的配对** 只解除自己。

电脑上按 `list` 的序号也可以：

```sh
pairfob forget 1
```

也可以 `pairfob forget iPhone`。多个同名设备时必须用序号。

要踢一台已经拿不到的手机，优先用电脑：

1. 在电脑上 `pairfob list`
2. `pairfob forget N`
3. 那台设备上的本地凭证会变成废的，打开 Pairfob 需要重新配对

## 丢失或卖掉手机

1. 立刻在电脑上 `forget` 对应条目
2. 若开过通知，订阅会一并失效
3. 如果怀疑电脑本身也不干净，见 [中继看不到什么](/zh/security)

## 一部手机，多台电脑

每台电脑各自安装、各自配对。安装命令相同：

1. 在另一台电脑：`curl -fsSL https://pairfob.com/install.sh | sh`
2. 在那台电脑：`pairfob pair`
3. 在这台手机：**设置 → 切换电脑 → 添加电脑**，再扫那台电脑当前的码（桌面浏览器是输入这串码）

这台手机按电脑各存一条凭证，下次打开会连回你最近用的那台。要切换时，点会话列表顶部的电脑名；宽屏时它在左栏顶部。

电脑休眠或不在线时，名单还在。Pairfob 不会删掉这条凭证，也不会把你踢回配对页。唤醒即可，不用重新配对。锁屏可以；合盖只有系统没睡才行。

某一行的 **忘记** 只删这台浏览器里的凭证。电脑上的设备名单还在，除非你在那边 `forget`，或在设置 → 电脑卡片 → 已配对设备里 **解除**。**解除这台设备的配对** 仍然只影响当前这台电脑的配对关系。

## 终端运行时

Pairfob 可以通过 Herdr TUI 或 `herdr-core`（`hc`）读取终端。Herdr 是默认值，支持标签页、分屏、worktree 和对话记录。core 里一个终端就是一个 pane，状态来自 OSC 7501，手机上只显示用 `hc` 启动的终端；在 Linux 和 macOS 上，本机的 Claude Code 会话支持对话记录。标签页、分屏、worktree 和布局操作需要使用 Herdr。

为 herdr-core 安装 Pairfob（需要先安装好 `hc`）：

```sh
curl -fsSL https://pairfob.com/install.sh | sh -s -- --runtime core
```

也可以显式设置 `PAIRFOB_RUNTIME=core`（或 `herdr`）后在前台运行 `pairfob run`。`pairfob runtime` 显示当前选择。安装脚本会把 `PAIRFOB_RUNTIME` 和 `PAIRFOB_HC` 的绝对路径写进登录服务，登录后仍是同一套运行时。

Pairfob 电脑端 v1.4.19 及更早版本在 hc 中只支持终端视图。使用支持 hc 对话的新版电脑端时，像平时一样用 `hc run --bg claude` 启动 Claude Code。在手机上打开会话，选择 **… → 对话**。只要 Claude Code 提供本机进程对应的会话记录，Pairfob 就能直接识别已经打开的对话，无需安装钩子或重启 Claude。

Claude 和 Pairfob 服务需要共用 `sessions/` 和 `projects/` 两个目录。用 `hc run --bg clauth start work` 启动时，账号目录下的这两个目录可以软链接回 `~/.claude`，Pairfob 服务继续使用这个共享配置目录。Pairfob 不会搜索隔离账号。hc 和 Herdr TUI 各自使用独立的协议编号。

如果旧版 Claude Code 没有提供这份记录，从 Pairfob 启动 `claude` 模板时会自动配置兼容钩子。手动启动的旧版会话可用 [兼容命令](/zh/cli) `pairfob agent-observation claude` 安装一次钩子，再恢复会话。要查看远端机器上的记录，请在那台机器上运行 Pairfob。

## Herdr 通过 SSH 连接的机器

如果已配对电脑上的 Herdr 保存了 SSH 机器（`herdr machine add`），手机可以直接把它们逐台加进来，不用配对码。

1. 连上那台电脑，打开 **电脑**
2. 在 **… 能连到的机器** 下面，点某台机器的 **添加**
3. 如果那台机器没装 Pairfob，确认 **安装**。电脑会通过它自己的 SSH 连接在那台机器上安装并启动

之后这台机器出现在电脑列表里，和其他电脑一样连接。它有自己的身份和密钥；第一台电脑只转交一次性的配对链接，之后不再需要它。

需要知道的：

- 每台机器点一次，每部手机各自添加
- 电脑必须能用不需要密码、不弹任何提示的 `ssh` 连到那台机器
- 机器是 Linux 或 macOS，并使用 Herdr 的默认会话
- 电脑和机器都需要 Pairfob 1.3.0 或更高版本。电脑用 `pairfob update` 升级

在电脑终端里，`pairfob machine list` 列出同样的机器，`pairfob machine link 名字` 在这里打印那台机器的配对码。

## 另一个窗口

同一台已配对手机上再开一个 Pairfob 页，旧窗口可能提示「这台设备的连接被另一个窗口接管了」。不同**设备**可以同时连；同一设备的多个窗口会互抢。
