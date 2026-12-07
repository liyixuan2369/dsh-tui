# dsh-tui

[![test](https://github.com/liyixuan2369/dsh-tui/actions/workflows/test.yml/badge.svg)](https://github.com/liyixuan2369/dsh-tui/actions/workflows/test.yml) [![license](https://img.shields.io/badge/license-MIT-7DA1DE.svg)](LICENSE)

DeepSeek Harness 的**终端界面**（TUI）——为当前这一版 `@deepseek-ai/dsh`（`0.2.3-alpha.3`）重写的版本。

一个进程，没有浏览器，没有 Electron，没有第二套协议：dsh-base 提供 agent 循环、模型、工具、持久化、沙箱与审批，本包只加一层终端界面，订阅的正是 Web 客户端渲染的同一组 `session/event` 与 `agent/assistant-stream` 通道。

![界面：雾蓝开屏、DEEPSEEK/HARNESS 点阵字标与圆角输入框](docs/screenshot.png)

![对话：工具卡 + ⎿ 结果槽 + 上下文条](docs/screenshot-chat.png)

![命令面板：打 / 列出全部命令与说明](docs/screenshot-palette.png)

![审批卡片：沙箱升级需要人点头，选 allow once 才执行](docs/screenshot-approval.png)

## 为什么不是装个现成的

社区里能直接用的 TUI（`dsh-TUI`、`deepseek-harness-tui`、`@dsh-ui/tui` 等）都锁定在 `0.2.2-rc.x` 及更早：它们要么把上游的客户端内核整棵 vendored 进来，要么照搬当时的 `dsh.client` 协议。DSH 的插件面在 `0.2.1` → `0.2.3` 之间改过若干次（组合包、根守卫时序、`ctx.root.accessor`、会话事件表），旧包装上去通常卡在启动装配阶段。

参考过的现成实现（都锁在旧版，没有直接沿用）：

- [ccch1mneyyy/dsh-TUI](https://github.com/ccch1mneyyy/dsh-TUI)：官方推荐过的那款，`0.20.x` 对齐 DSH `0.2.2-rc.x`
- [papachong/deepseek-harness-tui](https://github.com/papachong/deepseek-harness-tui)：OpenTUI/SolidJS，vendor 了整套客户端内核
- [TonyWang-hub/deepseek-harness-tui](https://github.com/TonyWang-hub/deepseek-harness-tui)：in-process，订阅客户端核心
- [zhou-tao/dsh-ui](https://github.com/zhou-tao/dsh-ui)：Ink，外挂 `127.0.0.1:3080` 的 wire 协议

前三个把上游客户端内核整棵搬进仓库、或照搬当时的 `dsh.client` 协议；第四个要求 Web 服务一直开着。0.2.1 → 0.2.3 之间组合包、根守卫时序、`ctx.root.accessor`、会话事件表都动过，旧包装上去通常卡在启动装配。

视觉则是另一回事：这次改版的雾蓝配色、点阵开屏、工具卡与输入框样式移植自第一款 `ccch1mneyyy/dsh-TUI`（MIT）。只取视觉词汇，代码仍由本仓库的渲染器实现，没有搬它的 React/Ink 组件树——署名与许可范围见 [NOTICE](NOTICE)。

所以这里换了一条更稳的路：**不碰客户端协议，直接跑在进程内的 agent 服务上**。只用上游公开、且随版本演进的这几样东西：

| 用途 | 接口 |
| --- | --- |
| 建/恢复会话 | `ctx.agents.create()` / `ctx.agents.resume()` |
| 提交输入 | `agent.followup(createUserMessage(...))` |
| 流式 token | `agent/assistant-stream` 事件（`text-delta` / `reasoning-delta` / `usage`） |
| 落盘事实 | `session/event`（`user/message`、`assistant/message`、`tool/call`、`tool/result`、`turn/end`） |
| 生命周期 | `agent/status`（running / idle） |
| 审批 | `approval/request` 瀑布，终端是链尾应答者 |
| 结构化提问 | `user-questions/request` 瀑布 |
| 命令 | `ctx.commands.execute()` |
| 会话列表 | `ctx.sessionQuery.listSessions()` |

没有 rpc、没有子进程、没有 wire 版本对齐问题——升级 dsh 时，只要这些服务还在，TUI 就还在。

## 安装

它是 dsh 的一个 **profile 插件包**，不是独立应用：需要一个已经装好 `@deepseek-ai/dsh` 的环境。

```sh
# 1. 拿到代码
git clone https://github.com/liyixuan2369/dsh-tui.git ~/dsh-tui
cd ~/dsh-tui

# 2. 让包内 import 解析到宿主的 @deepseek-ai（同一份模块实例，不能复制）
mkdir -p node_modules
ln -sfn "$(npm root -g)/@deepseek-ai/dsh/node_modules/@deepseek-ai" node_modules/@deepseek-ai

# 3. 建 profile
mkdir -p ~/.dsh/profiles/tui/node_modules
ln -sfn ~/dsh-tui ~/.dsh/profiles/tui/node_modules/dsh-tui
cat > ~/.dsh/profiles/tui/package.json <<'JSON'
{
  "name": "dsh-profile-tui",
  "private": true,
  "dependencies": { "dsh-tui": "link:~/dsh-tui" },
  "dsh": { "profile": { "bundles": ["@deepseek-ai/dsh-base", "dsh-tui"] } }
}
JSON

# 4. 启动
~/dsh-tui/bin/dsh-tui --help    # 验证装配（不花 token）
~/dsh-tui/bin/dsh-tui           # 进去
```

想在任何目录直接敲 `dsh-tui`，把 `bin/dsh-tui` 链到 PATH 里：

```sh
ln -sfn ~/dsh-tui/bin/dsh-tui ~/.local/bin/dsh-tui   # 或 ~/.npm-global/bin/
```

逐步说明、原理与常见报错见 **[docs/INSTALL.md](docs/INSTALL.md)**。

## 用法

```sh
dsh-tui                       # 新会话
dsh-tui --resume session-…    # 恢复某个已保存的会话
dsh-tui --model deepseek-v4.1-flash --effort high
dsh-tui --permission-mode read-only
dsh-tui --cwd /path/to/repo
dsh-tui --no-color            # NO_COLOR 环境变量同样生效
```

### 按键

| 键 | 作用 |
| --- | --- |
| `enter` | 发送；运行中发送会排队到下一轮 |
| `alt+enter` | 输入换行（多行 prompt） |
| `↑` / `↓` | 历史输入（跨进程保留在 `$DSH_HOME/tui/history.json`，命令与连续重复不入库） |
| `←` / `→` / `home` / `end` | 行内移动 |
| `ctrl+c` | 取消当前轮；空行上连按两次退出 |
| `ctrl+d` | 退出 |
| `ctrl+l` | 重绘（窗口错乱时用） |
| `ctrl+u` / `ctrl+k` / `ctrl+w` | 删到行首 / 行尾 / 上一个词 |

粘贴走 bracketed paste，多行代码直接贴不会误触发发送。

### 命令

TUI 自己实现的：`/help` `/new` `/resume` `/sessions` `/model [id\|list]` `/permission` `/thinking` `/cwd` `/cd [path]` `/export [path]` `/notify [on\|off]` `/clear` `/quit`。打 `/` 会出命令面板（边打边过滤，`Tab` 补全，`↑↓` 选）。

其余转交运行时命令注册表，当前 profile 里有：`/compact` `/feedback` `/goal` `/plan`。

`/model`、`/cd`、`/permission`、`/resume` 不带参数时会弹选择器/输入框，不用背参数。

`/export` 把当前转录写成 Markdown（默认落在工作目录，文件名带会话 id 与时间戳），工具结果按行数截断、思考收进 `<details>`。粘贴超过 4000 字符会先确认；一轮跑超过 10 秒结束时响铃并发出 OSC 9 通知（`/notify off` 可关）。`dsh-tui --continue` 直接续上当前目录最近一次会话。

## 界面

视觉是深色「雾蓝」主题（`lib/theme.js`）：主色 `#7DA1DE`、暖白正文、低饱和提示灰。颜色按终端能力降级：truecolor → 最近 xterm-256 → `NO_COLOR` / `--no-color` 无色；`DSH_TUI_COLOR=truecolor|256` 可强制档位。

- **开屏**：`DEEPSEEK` / `HARNESS` 各 5 行点阵字（`lib/bigfont.js`），两行各自从左到右横向渐变（`accent → activity`、`activity → 近白 #D7E4FF`），字距按上游的等宽契约解（DEEPSEEK 1 / HARNESS 2），两行画出来一样宽。宽度不够换五列窄体，再窄退成一行普通标题。上方 `✦ dsh-TUI 版本`，下方模型、引导语、会话 id，整体居中。
- **输入区**：只有上下两条横线，没有左右竖线——`╭──╮` / `❯ … ⛶` / `╰──╯`，`❯` 贴左边缘、`⛶` 贴右边缘，左右各留 2 列外边距；空输入时不画占位文案。运行时 `❯` 变 `…`、边框转高亮色。框下页脚是 `model · effort · 目录`。
- **工具卡**：按类别着色的 dot（exec 绿 / read 青 / write 紫 / web 蓝 / task 玫瑰），运行中 `●`、完成 `•`、失败 `✗`；工具名单独着色并加粗，标题用正文色，结果挂在 ` ⎿ ` 槽下，超预算省略成 `… +N lines`。
- **工作行与上下文条**：输入框上方常驻一条 `▱▱▱▱▱ · 8.0k/1.0M · 6% · tools 309`（用背景色块填，无色终端退化成 `▰▱`）；运行时上面多一行 `◐ Thinking · 12s ↓170`（月亮相位 spinner）。
- **流式**：思考在 `✻` 下最多 4 行、正文最多 10 行实时重绘；提交时整段落到转录里，落点和流式时同列，不会横向跳。
- **审批/提问**：圆角菜单面板，`↑/↓` 选、`enter` 确认、`esc` 取消，多选空格。
- **导出**：`/export` 把转录写成 Markdown（工具结果按预算截断、思考折叠成 `<details>`），文件名带会话 id 和时间戳。
- **追加式转录**：只有底部活动区重绘，已完成内容一次性写进终端回滚缓冲区，所以原生滚动、搜索、复制都还能用。终端 stdin/stdout/stderr 都由界面接管：插件日志进 `~/.dsh/logs/tui.log`，只有像故障的行才升成转录里的 notice。

## 结构

```
lib/index.js   插件入口：参数解析、--help、装配审批与提问应答者
lib/app.js     核心状态机：一个 Agent、事件折叠、输入、模态、命令
lib/render.js  条目 → 终端行（开屏字标、工具卡、思考、代码块、通知）
lib/theme.js   雾蓝配色、按类别的工具色、真彩色/256/无色三档降级
lib/bigfont.js 5 行点阵字标（bold / classic 两套字模）
lib/screen.js  终端所有权：raw mode、提交区、活动区重绘
lib/keys.js    原始字节 → 按键 / 文本 / 粘贴
lib/ansi.js    颜色、显示宽度、换行
lib/diagnostics.js  stderr 改道：别处插件的诊断收成界面内提示
test/          渲染单测 + 字节流回放器（把日志还原成屏幕）
```

终端接管 stdout 和 stderr：有些不属于本界面的插件会把日志打到 stdout，那会直接糊在活动区里。入口把 `process.stdout.write` 换成 stderr，渲染器自己留着真正的 writer；stderr 的写入再由 `lib/diagnostics.js` 收成界面内的一行提示，避免把重绘区顶歪。

`test/replay.mjs` 值得单独说：把一段输出字节流重新“放”成屏幕，用来确认重绘逻辑没有把旧行留在屏上——比对着截图猜快得多。

```sh
node test/render.test.mjs   # 纯渲染 12 项
node test/app.test.mjs      # 界面逻辑 12 项（无 dsh 安装时自动跳过）
node test/replay.mjs log.raw 90 28 # 回放一段输出
```

## 验证情况

- `test/render.test.mjs`：纯模块 12 项（布局、光标、字宽、调色板、字形、擦除序列、字节解码），无 dsh 安装也能跑。
- `test/app.test.mjs`：界面逻辑 13 项（输入框几何、活动区预算、上下文条、模态框、命令面板、流式渲染），缺运行时会自动跳过。
- 真实模型跑通：流式思考与正文、连续两次 `bash` 工具卡、`ask_user_question` 菜单往返、`/model` 选择器、`/sessions` 与 `/resume`（含历史回放）、`--resume`、`/help`、`/cd` 输入框、`/permission` 选择器。
- **审批卡片端到端**：`/permission` 切到 `read-only` → 让模型写工作区文件 → 沙箱拒绝并报“可升级” → 模型带 `sandbox_permissions` 重试 → 弹出 `approve bash?` 面板（显示升级理由）→ 选 `allow once` → 工具以 `workspace-write` 重跑成功、文件落盘（`docs/` 外临时文件已清理）。
- Ctrl+C 取消一轮、`/quit` 正常退出并复原终端（光标、bracketed paste、SGR）。
- `/export` 导出后逐行为 Markdown（标题、会话元信息、`## You` / `## Assistant`、`### Tool: bash` + 围栏代码块）。
- `--continue` 续上当前目录最近一次会话；`/new` 在回合进行中会先取消旧回合，不再把 spinner 带进新会话。
- 粘贴 5,039 字符触发确认面板，选 `paste` 后进输入框；输入框最多长到 10 行再内部滚动。
- 输入历史跨进程保留（`$DSH_HOME/tui/history.json`），命令与连续重复不入库。

## 已知边界

- 一轮里 `assistant/message` 落盘时才会有一次完整提交；流式内容只活在底部活动区（长回答会只显示尾部）。
- 没有转录面板/侧栏；`/resume` 是菜单选择，不是列表页。
- 多行输入的行内光标按软换行定位，超长行不做水平滚动。
- 尚未实现图片粘贴（模型侧 `read_image` 可用）。

## 署名与许可

本包以 MIT 发布。界面视觉（雾蓝配色、`DEEPSEEK` / `HARNESS` 点阵字标、工具卡与输入框样式）移植自 [ccch1mneyyy/dsh-TUI](https://github.com/ccch1mneyyy/dsh-TUI)（MIT，© 2026 chimney）：改动落在 `lib/theme.js`、`lib/bigfont.js`、`lib/render.js` 三个文件，没有整包 fork，也没有采用它的 React/Ink 组件树、客户端内核与协议层。移植范围、上游 MIT 全文与“未采用部分”的说明见 [NOTICE](NOTICE)。
