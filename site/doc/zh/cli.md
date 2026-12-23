---
title: 电脑上的命令
description: pair、list、forget、doctor、update。装好后后台跑，敲 pairfob 看状态。
---

# 电脑上的命令

装好后 Pairfob 在后台跑。终端里直接敲 `pairfob`（后面不跟子命令）会打印状态并退出：在不在跑、配了对几台、Herdr 开没开。没在跑时会打印恢复建议，并以非零状态退出。

```
Pairfob is running.
1 device paired.
Herdr is on.

  pairfob pair     pair a device
  pairfob list     what's paired
  pairfob doctor   full check
```

没在跑时，按提示执行对应的服务命令，或用 `pairfob run` 在前台运行。睡眠和注销会停掉登录服务，回到同一次会话后再起来。

## 日常命令

```sh
pairfob pair      # 配对手机、平板或另一台电脑
pairfob list      # 已经配对的设备
pairfob forget 1  # 解除第 1 台（序号来自 list）
pairfob doctor    # 本机检查
pairfob runtime   # 查看选用的终端运行时（herdr 或 herdr-core）
pairfob run       # 在前台运行 daemon
pairfob update    # 换成最新版本并重启用户服务
pairfob version
pairfob help
```

`forget` 也可以写设备名；重名时必须用序号。`unpair` 是 `forget` 的别名。

`pairfob machine list` 列出这台电脑上 Herdr 保存的 SSH 机器，`pairfob machine link 名字 [--install]` 让设备和其中一台配对（带 `--install` 时若远端缺少 Pairfob 会直接通过 SSH 安装，不再询问）。见 [Herdr 通过 SSH 连接的机器](/zh/devices)。

`pairfob runtime [--json]` 输出当前选用的终端运行时（`herdr` 或 `herdr-core`）、来源、命令、版本与协议号。

在 macOS 13 及以上版本，`pairfob desktop setup|enable|enable-control|standby-on|standby-off|disable|status` 用于管理本机按需开启的 P2P 远程桌面授权（仅查看或查看+键鼠控制、可选系统声音、剪贴板同步，以及外接电源防空闲睡眠）。见 [在外面用手机连接 Mac 桌面](/zh/install#在外面用手机连接-mac-桌面)。

`pairfob agent-observation gemini|cline|amp|maki|cmd` 为手动启动的 Agent 安装本机标题和进度钩子/插件，使 Pairfob 之外打开的对应会话也能获得实时对话观测。

[herdr-core 里的本机 Claude Code 会话](/zh/devices#终端运行时) 默认自动识别。仅在旧版 Claude Code 缺少进程会话记录且手动启动时，才需要运行 `pairfob agent-observation claude` 安装兼容钩子，再启动或恢复会话。

## 额度和钥匙串

`pairfob quota list` 查询一次已启用的订阅额度。macOS 上，
`pairfob quota authorize cursor` 主动允许显示钥匙串授权提示；也支持 `claude`、
`antigravity` 和 `factory`。自行修改权限后，`pairfob quota retry cursor` 恢复静默读取。
这些命令不会输出凭据。额度来源选择和授权方式见
[macOS 权限排查](/zh/troubleshoot#macos-反复询问文件访问权限)。

`pairfob quota-setup-claude` 通过配置 Claude 的 `settings.json` 中的 `statusLine` 启用 Claude Code 订阅额度采集（原配置会备份为 `settings.json.pairfob-backup`）。

## setup

`pairfob setup` 自动安装缺少的最新稳定版 Herdr，按需启动并验证接口。`--no-install-herdr` 禁止下载；`--non-interactive` 不会禁止补齐依赖。已有安装直接复用。`doctor` 只诊断。Pairfob 管理的运行组件使用 `pairfob setup --update-herdr` 更新，见 [Herdr 更新](/zh/install#herdr-runtime)。

## doctor

```
Pairfob <version>

  Installed   <version>
  Process     <version> (PID 1234)
  Running     yes
  Paired      1
  Herdr       ready (0.8.2, protocol 20)
  P2P         on
  Origin      pairfob.com
```

| 项 | 正常 | 不正常时 |
| --- | --- | --- |
| Running | yes | `service not installed` → `pairfob service install`；`service stopped` → `pairfob service start`；`service running but not answering` → `pairfob service restart`；状态查询失败 → `pairfob service status` |
| Paired | ≥ 1 | 还没配对，跑 `pairfob pair` |
| Herdr | `ready` | `not installed` / `installed but not running` / `incompatible server` / `unavailable` |
| P2P | `on` | `off` 表示这台电脑只用中继（`PAIRFOB_P2P=0`）；`unknown` 重启 Pairfob 后会恢复 |
| Origin | `pairfob.com` | 还没登记 |

`doctor` 在 Running 或 Herdr 不正常时会以失败退出，方便脚本检测。
`pairfob doctor --json` 把同一份检查输出成一个 JSON 对象，退出码保持一致。
`pairfob doctor --bundle [--out PATH]` 在本机写一个 zip，包含检查报告、
`pairfob.log` 和 `audit.log` 最后 300 行，以及状态摘要。它会把用户主目录和
疑似密钥的值替换掉，只保存在本机，不会上传。

`Installed` 是当前命令的版本，`Process` 是实际响应本机请求的后台进程版本。两者不一致时执行 `pairfob service restart`。很旧的 daemon 无法报告真实版本，手机会显示版本未知，不再把旧接口固定返回的 `0.1.0` 当成发行版本。

## 服务

安装脚本默认会装用户服务。`doctor` 和未运行状态会建议对应的 install、start、restart 或 status 命令，保持服务不变。需要前台运行时使用 `pairfob run`。在终端直接输入 `pairfob` 只显示状态；登录服务仍按原来的方式启动 daemon。需要手调服务时：

```sh
pairfob service status
pairfob service restart
pairfob service stop
pairfob service start
pairfob service uninstall
pairfob service install
```

推送相关的环境变量不会自动写进服务文件，需要的话见 [通知](/zh/push)。

## 更新

```sh
pairfob update
```

换成最新版本并重启已安装的用户服务。不要把 `install.sh` 再跑一遍当更新。托管的二进制用 SemVer（`pairfob version`）；网站构建号是另一套日期戳。

即使文件已经最新，更新命令也会核对后台进程的版本、程序文件与用户服务 PID。安装和重启同样等待对应进程稳定就绪后才报告成功。独立运行的旧进程只有在所属用户、可执行文件和状态目录都能核实时才会被接管，否则会指出冲突，要求明确处理该进程。已有配对会保留。

下载会显示已接收字节数，临时失败后重试一次。每次最多十分钟，连续 45 秒没有进展则中止；替换文件前仍校验 SHA-256。如果代理反复卡住下载，需要检查当前终端的代理配置，更新命令不会自行修改代理设置。

手机会检查电脑端新版本并显示更新提醒。设置页中，支持的用户服务安装会提供写明新版本号的“更新到 v…”按钮。确认后连接会短暂中断，校验过的新二进制启动后自动重连；只有确认运行版本后才显示完成。新版本启动失败时可恢复旧二进制。旧 daemon 需要先手动执行一次 `pairfob update` 才能启用此流程。另外，同一 major.minor 内的补丁版本会自动安装：daemon 每六小时读取一次 `https://dl.pairfob.com/daemon/VERSION`，目标版本连续保持最新达到观察窗口（`PAIRFOB_AUTO_UPDATE_SOAK`，默认 12 小时）、且 60 秒内没有 RPC 时才安装。用 `PAIRFOB_AUTO_UPDATE=0` 关闭；`PAIRFOB_AUTO_UPDATE_CHECK` 调整检查间隔。


## 进阶（日常帮助里不列）

这些仍然可用，主要给自动化和排障：

| 命令 | 用途 |
| --- | --- |
| `pairfob pair new` | 只开配对、打印码，不进入交互确认 |
| `pairfob pair offer [--check]` | 为远端操作进程输出 JSON 配对事件流；关闭 stdin 会取消并拒绝该配对位 |
| `pairfob pair accept` / `deny` | 不按 Enter、用命令确认或拒绝 |
| `pairfob quota-statusline [prev]` | 由 Claude Code `statusLine` 调用的辅助命令，在本地缓存额度并透传给原有命令 |
| `pairfob enroll` | 再登记一次。安装脚本已经做过 |
| `pairfob relay rekey` | 轮换重连凭据 |
| `pairfob device revoke <id>` | 按设备 id 吊销（`forget N` 更常用） |
