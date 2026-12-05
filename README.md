# dsh-tui

DeepSeek Harness 的**终端界面**（TUI）——为当前这一版 `@deepseek-ai/dsh`（`0.2.3-alpha.3`）重写的版本。

一个进程，没有浏览器，没有 Electron，没有第二套协议：dsh-base 提供 agent 循环、模型、工具、持久化、沙箱与审批，本包只加一层终端界面，订阅的正是 Web 客户端渲染的同一组 `session/event` 与 `agent/assistant-stream` 通道。

![界面：流式回答 + 工具卡 + 状态行](docs/screenshot.png)

## 为什么不是装个现成的

社区里能直接用的 TUI（`dsh-TUI`、`deepseek-harness-tui`、`@dsh-ui/tui` 等）都锁定在 `0.2.0-rc.x` 时代：它们要么把上游的客户端内核整棵 vendored 进来，要么照搬当时的 `dsh.client` 协议。DSH 的插件面在 `0.2.1` → `0.2.3` 之间改过若干次（组合包、根守卫时序、`ctx.root.accessor`、会话事件表），旧包装上去通常卡在启动装配阶段。

参考过的现成实现（都锁在旧版，没有直接沿用）：

- [ccch1mneyyy/dsh-TUI](https://github.com/ccch1mneyyy/dsh-TUI)：官方推荐过的那款，`0.16.x` 对齐 DSH `0.2.0-rc.2`
- [papachong/deepseek-harness-tui](https://github.com/papachong/deepseek-harness-tui)：OpenTUI/SolidJS，vendor 了整套客户端内核
- [TonyWang-hub/deepseek-harness-tui](https://github.com/TonyWang-hub/deepseek-harness-tui)：in-process，订阅客户端核心
- [zhou-tao/dsh-ui](https://github.com/zhou-tao/dsh-ui)：Ink，外挂 `127.0.0.1:3080` 的 wire 协议

前三个把上游客户端内核整棵搬进仓库、或照搬当时的 `dsh.client` 协议；第四个要求 Web 服务一直开着。0.2.1 → 0.2.3 之间组合包、根守卫时序、`ctx.root.accessor`、会话事件表都动过，旧包装上去通常卡在启动装配。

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

已经装好了（本机）：

```
/home/user/dsh-tui                      # 包本体
~/.dsh/profiles/tui                     # profile：dsh-base + dsh-tui
~/.npm-global/bin/dsh-tui               # 启动脚本
```

启动：

```sh
dsh-tui                       # 或 dsh --profile tui
```

从零复刻的话：

```sh
# 1. 包（本地目录即可，不必发布）
git clone … /path/to/dsh-tui
#   /path/to/dsh-tui/node_modules/@deepseek-ai -> dsh 安装目录里的同名 scope
#   （让包内 import 与宿主解析到同一份模块实例）

# 2. profile
mkdir -p ~/.dsh/profiles/tui/node_modules
ln -sfn /path/to/dsh-tui ~/.dsh/profiles/tui/node_modules/dsh-tui
cat > ~/.dsh/profiles/tui/package.json <<'JSON'
{
  "name": "dsh-profile-tui",
  "private": true,
  "dependencies": { "dsh-tui": "link:/path/to/dsh-tui" },
  "dsh": { "profile": { "bundles": ["@deepseek-ai/dsh-base", "dsh-tui"] } }
}
JSON
```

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
| `↑` / `↓` | 历史输入 |
| `←` / `→` / `home` / `end` | 行内移动 |
| `ctrl+c` | 取消当前轮；空行上连按两次退出 |
| `ctrl+d` | 退出 |
| `ctrl+l` | 重绘（窗口错乱时用） |
| `ctrl+u` / `ctrl+k` / `ctrl+w` | 删到行首 / 行尾 / 上一个词 |

粘贴走 bracketed paste，多行代码直接贴不会误触发发送。

### 命令

TUI 自己实现的：`/help` `/new` `/resume` `/sessions` `/model [id] [effort]` `/thinking` `/cwd` `/cd <path>` `/clear` `/quit`。

其余转交运行时命令注册表，当前 profile 里有：`/compact` `/feedback` `/goal` `/permission` `/plan`。

## 界面

- **流式**：正文与思考实时增量渲染，思考默认折叠到 6 行，`/thinking` 展开。
- **工具卡**：`⏺ 工具名 参数摘要` + 首行 `⎿` 结果；超过预算自动省略并标 `… +N lines`，失败标红。
- **状态行**：模型 · 推理档位 · 用量 · 工作目录，运行中带 spinner 与耗时。
- **审批/提问**：菜单模态，`↑/↓` 选、`enter` 确认、`esc` 取消，多选用空格。
- **追加式转录**：只有底部活动区会重绘，已完成内容直接写进终端回滚缓冲区，所以原生滚动、搜索、复制都还能用。

## 结构

```
lib/index.js   插件入口：参数解析、--help、装配审批与提问应答者
lib/app.js     核心状态机：一个 Agent、事件折叠、输入、模态、命令
lib/render.js  条目 → 终端行（工具卡、思考、代码块、通知）
lib/screen.js  终端所有权：raw mode、提交区、活动区重绘
lib/keys.js    原始字节 → 按键 / 文本 / 粘贴
lib/ansi.js    颜色、显示宽度、换行
test/          渲染单测 + 字节流回放器（把日志还原成屏幕）
```

终端接管 stdout：有些不属于本界面的插件会把日志打到 stdout，那会直接糊在活动区里。入口把 `process.stdout.write` 换成 stderr，渲染器自己留着真正的 writer。

`test/replay.mjs` 值得单独说：把一段输出字节流重新“放”成屏幕，用来确认重绘逻辑没有把旧行留在屏上——比对着截图猜快得多。

```sh
node test/render.test.mjs          # 渲染与布局单测
node test/replay.mjs log.raw 90 28 # 回放一段输出
```

## 验证情况

- `test/render.test.mjs`：布局、模态、工具卡省略、内联样式、擦除序列，10 项全过。
- 真实模型跑通：流式思考 + `bash` 工具卡（两次连续调用）、`ask_user_question` 菜单往返、`/model` 列表、`/sessions` 与 `/resume`（含历史回放）、`/help`、`--resume`、Ctrl+C 取消。
- 审批应答者（`approval/request`）与提问共用同一个菜单组件；当前默认沙箱下 `workspace-write` 很少触发提问，未单独跑通真实审批卡。

## 已知边界

- 一轮里 `assistant/message` 落盘时才会有一次完整提交；流式内容只活在底部活动区（长回答会只显示尾部）。
- 没有转录面板/侧栏；`/resume` 是菜单选择，不是列表页。
- 多行输入的行内光标按软换行定位，超长行不做水平滚动。
- 尚未实现图片粘贴（模型侧 `read_image` 可用）。
