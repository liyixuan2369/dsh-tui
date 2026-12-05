# dsh-tui 渲染回归审计

- 审计对象：`/home/user/dsh-tui`（in-process TUI，`dsh --profile tui` / `dsh-tui`）
- 环境：DSH `0.2.3-alpha.3`，Node `v24.9.0`，审计 shell 中 `TERM=dumb`、`NO_COLOR=1`；采集 pty 尺寸 `100x30`（另做 `80x24`、`70x20` 对照）
- 方法：真实 pty 跑 `dsh-tui` 抓原始字节 → 用回放器还原每一帧屏幕 → 逐帧检查活动区行数、边框宽度、光标行列、上一帧残字
- 真实模型调用：**2 次**（1 次完整 `Run: echo audit-ok` 轮次；1 次在 resize 采集里被 `SIGTERM` 打断）。全程未发 `\x03`，退出用 `/quit` 或 `timeout` 的 `SIGTERM`
- 本报告只出结论，未修改 `lib/` 下任何代码（`git status` 中 lib 的改动是审计开始前就有的）

## 0. 结论摘要

共发现 **11 个问题**：高危 2、中危 4、低危 5。最严重的是：

> **着色模式（真实终端默认就是着色模式）下，任何模态框一出现就整进程崩溃**：`/resume`、审批弹窗、`ask_user_question` 全都会 `exit 1`，而且不打印任何错误（错误被 stderr 路由吞掉）。根因是 `renderModal()` 用了不存在的 `PALETTE.permission`，`theme.fg(undefined)` → `parseHex(undefined).slice` 抛 `TypeError`。现有单测全过，是因为 `test/render.test.mjs` 用的是 `createTheme({ mode: 'none' })`，无色模式下 `fg()` 不会走 `parseHex`。

第二严重的是退出不复原终端：**退出后光标保持隐藏（`\x1b[?25h` 从未发出）、bracketed paste 未关（`\x1b[?2004l` 从未发出）、也没有换行**，真实 shell 里随后打印的提示符会直接打进残留的输入框里（见问题 2 的实测截图）。

修复优先级建议：**P0 = 问题 1、2**；P1 = 3、4、5、6；P2 = 7、8、9、10、11。

---

## 1. 采集与回放方法

### 1.1 抓取模板（stdout 落文件，stderr 另存）

启动较慢（本机 3.5–14s 不定，取决于 MCP/模型列表网络超时），所以不要用固定 `sleep 3`。下面用「等 `raw` 文件出现第一个字节 + sleep 2」代替，能稳定在 TUI ready 之后送键：

```bash
export PATH=/home/user/.npm-global/bin:$PATH
rm -f /tmp/audit.raw /tmp/audit.err
{ while [ ! -s /tmp/audit.raw ]; do sleep 0.1; done; sleep 2
  printf '/help\r'; sleep 2.5
  printf '/sessions\r'; sleep 2.5
  printf '/quit\r'; sleep 2
} | COLUMNS=100 LINES=30 timeout 60 \
    script -qec "cd /home/user && env -u NO_COLOR dsh-tui >/tmp/audit.raw 2>/tmp/audit.err" /dev/null >/dev/null 2>&1
node /home/user/dsh-tui/test/replay.mjs /tmp/audit.raw 100 30
```

要点：

- `stdout` 被重定向成普通文件时（任务给的模板就是这样），`detectColorMode()` 会落到 `none`，颜色不参与；**要复现与真实终端一致的着色路径，必须显式加 `DSH_TUI_COLOR=256`（或真彩色环境）**，否则问题 1 复现不出来。
- `script` 的 pty 尺寸是 `0x0`，TUI 会退到环境变量 `COLUMNS/LINES` 解析，所以回放时用 `100 30` 与之一致。
- 不要发 `\x03`；采集结束时用 `/quit\r`，或故意让 `timeout` 发 `SIGTERM`（回放器保留最后一帧；`timeout` 返回 124 属正常）。

### 1.2 回放工具的已知局限

`test/replay.mjs` 把每个字符都按 1 列算，CJK 会偏窄；它也不实现终端的「pending wrap」。本次审计另用了一个宽字符正确、带 DEC 自动换行、并能按输出块切帧的临时回放器（在 `/tmp/replay2.mjs`，见附录），逐帧扫描器在 `/tmp/scan-frames.mjs`。**报告里贴的屏幕片段都只含 ASCII/框线行，两个回放器输出一致**，可以直接用仓库里的 `test/replay.mjs` 复现。

### 1.3 逐帧不变量扫描

对每个 PTY 采集的**每一次输出 burst** 都做一次屏幕快照，然后检查：

- 框线行（`╭ ╰ │`）显示宽度必须恰好 = 终端宽度（100 或 80）
- 框体内部每一行必须是 `│…│`
- 页脚以下的屏幕行必须全空（残影会在这里暴露）
- 不能出现「有 `│` 但上方没有 `╭`」（上边框被裁）
- 同一帧不能有多个上下文条 / 多个工作行

扫描结果：

| 采集 | 帧数 | 异常帧 |
| --- | --- | --- |
| 启动 + 模型列表通知 | 6 | 0 |
| `/help` + `/sessions` | 13 | 0 |
| 多行输入 + 左右移动 + `ctrl+l` | 13 | 0 |
| 模态框 `/resume`（无色） | 12 | 0 |
| 真实模型轮次 `Run: echo audit-ok` | **680** | **0** |
| 40 行粘贴（溢出） | 12 | 6（问题 3） |
| 80x24 `/resume`（20 条会话） | 14 | 1（问题 3） |

---

## 2. 覆盖矩阵

| 场景 | 怎么做的 | 结果 |
| --- | --- | --- |
| 1. 启动首屏 | pty 启动 → 回放首帧；等 context 水合后的刷新帧 | 正常（见 §4.1 证据） |
| 2. `/help`（超一屏、强制滚动） | 启动后送 `/help`，抓 commit 前/后帧 | 正常：擦除/提交/重绘无残字（§4.2） |
| 3. `/sessions` | 同上；一次列出 20 条，分两批 commit | 正常（§4.3） |
| 4. 多行输入 | bracketed paste 三行、左右移动、`ctrl+l` 重绘 | 框会随行数长高、边框整宽；但光标偏左 1 列（问题 4）、`⛶` 每行重复（问题 10） |
| 5. 模态框 | `/resume` 开菜单 + `esc` 取消；`/model` 列表 | 无色模式几何正常、esc 擦除干净；**着色模式必崩（问题 1）**、80x24 丢上边框（问题 3） |
| 6. 运行中 | `Run: echo audit-ok`（1 次完整模型轮次，约 78s） | 工作行/工具卡进出无残字；但流式 token 从不显示（问题 6） |
| 7.（补充）80x24 | 同场景压到 80x24 | 框/页脚整宽；20 项模态框上边框被裁（问题 3） |
| 8.（补充）resize | `100x30 → 80x24 → 100x30 → 70x20`（SIGWINCH） | 每次 resize 后 `2J` + 全量重印，回放无可视残影（局限见 §6） |

---

## 3. 问题详情

### 问题 1. 着色模式下打开任何模态框都会整进程崩溃（`exit 1`，无错误提示）

`[已复现]` 严重度：**高**

#### 复现命令

```bash
export PATH=/home/user/.npm-global/bin:$PATH
rm -f /tmp/audit-modal.raw /tmp/audit-modal.err
{ while [ ! -s /tmp/audit-modal.raw ]; do sleep 0.1; done; sleep 2; printf '/resume\r'; sleep 5; } \
 | COLUMNS=100 LINES=30 DSH_TUI_COLOR=256 timeout 60 \
   script -qec "cd /home/user && env -u NO_COLOR dsh-tui >/tmp/audit-modal.raw 2>/tmp/audit-modal.err" /dev/null >/dev/null 2>&1
echo "exit=$?"                                  # 期望 0、实际 1：进程崩溃
wc -c /tmp/audit-modal.err                      # 0：错误信息一个字都没有
node /home/user/dsh-tui/test/replay.mjs /tmp/audit-modal.raw 100 30 | tail -12
```

更小的、不依赖 TUI 启动的复现（直接调渲染函数）：

```bash
cd /home/user/dsh-tui && node --input-type=module -e "
import { TuiApp } from '/home/user/dsh-tui/lib/app.js'
import { createTheme } from '/home/user/dsh-tui/lib/theme.js'
const app = Object.create(TuiApp.prototype)
app.theme = createTheme({ mode: '256' })          // 换成 mode:'none' 就正常
app.modal = { kind: 'menu', title: 'resume a session', detail: '',
  options: [{ label: 'a' }], multiSelect: false, selected: new Set(), index: 0, resolve() {} }
try { app.renderModal(80) } catch (e) { console.log('THROW:', e.constructor.name + ':', e.message) }
"
# 输出：THROW: TypeError: Cannot read properties of undefined (reading 'slice')
```

#### 现象

`/resume` 回车后，屏幕上只多出「用户消息 + 重绘的输入框」，模态框从未出现，随后进程已退出：

```
❯ /resume                              ← 用户消息已提交
 ▱▱▱▱▱▱▱▱ · ctx 0 · tools 309          ← 重绘了一次活动区
╭──────────────────────────────────────────────────────────────────────────────────────────────────╮
│ ❯ ask anything · /help for commands                                                             ⛶│
╰──────────────────────────────────────────────────────────────────────────────────────────────────╯
 deepseek-flash · auto · /home/user
```

（`exit=1`、`stderr` 0 字节；鼠标/键盘之后不再有响应。`/resume`、审批瀑布 `approval/request`、`ask_user_question` 都走同一个 `renderModal`，一视同仁地崩。）

#### 根因判断

- `lib/app.js:717`：`const paint = theme.fg(PALETTE.permission)`
- `lib/theme.js` 的 `PALETTE` 里**没有 `permission` 这个 key**（有 `accent / inactive / subtle / warning / merged / suggestion / activity / pale ...`，就是没有 `permission`）。
- `lib/theme.js:47` `parseHex(hex)` 第一行就是 `hex.slice(1)`；`hex === undefined` → `TypeError`。
- 但 `lib/theme.js` 的 `fg = (hex) => ...` 在 `mode === 'none'` 时会直接 `return String(text)`，**不会碰 `code(hex)`/`parseHex`** —— 所以无色模式安然无恙。
- `test/render.test.mjs:14` 恰好是 `const theme = createTheme({ mode: 'none' })`，第 108 行「menu modal renders inside a box」因此永远测不到这条路径。**单测全绿不代表有颜色时能跑**。
- 崩溃后错误不可见是第二个 bug：`lib/app.js:369` 的 `uncaughtException` 处理走 `this.err.write(...)`，但 `lib/index.js` 早已把 `process.stderr.write` 换成了 `lib/diagnostics.js` 的路由，路由又把文本攒进 `pendingDiagnostics`（150ms 后才 `push`），而 handler 紧接着 `process.exit(1)` —— 这条诊断永远没机会被渲染。所以用户看到的是「静默退出」。

#### 建议修法

1. 给 `PALETTE` 补 `permission`（例如 `permission: '#D194AE'`，和工具卡 write 类同色），或用现成的 `warning`/`merged` 顶替。
2. 顺手加固 `theme.fg()`：`hex` 不是 `#rrggbb` 时降级为无色/当前色而不是抛错（未知调色板 key 不应能把 UI 打死）。
3. 单测矩阵补一个 `mode: '256'` 的 `renderModal` 用例；现在的测试只覆盖无色。
4. `uncaughtException` 里的诊断要在 `restoreStderr()` 之后直接 `process.stderr.write`（用 `writeThrough`），不要走被路由的通道。

---

### 问题 2. 退出不复原终端：光标保持隐藏、bracketed paste 未关、没有换行 → 后续 shell 提示符打进输入框

`[已复现]` 严重度：**高**

#### 复现命令（字节级）

```bash
export PATH=/home/user/.npm-global/bin:$PATH
rm -f /tmp/audit-quit.raw
{ while [ ! -s /tmp/audit-quit.raw ]; do sleep 0.1; done; sleep 2; printf '/quit\r'; sleep 3; } \
 | COLUMNS=100 LINES=30 timeout 45 \
   script -qec "cd /home/user && env -u NO_COLOR dsh-tui >/tmp/audit-quit.raw 2>/dev/null" /dev/null >/dev/null 2>&1
for seq in $'\e[?25l' $'\e[?25h' $'\e[?2004h' $'\e[?2004l' $'\e[0m'; do
  printf '%q -> %s\n' "$seq" "$(grep -cF "$seq" /tmp/audit-quit.raw)"
done
tail -c 32 /tmp/audit-quit.raw | cat -v
```

实际输出（5 次采集结果一致）：

```
$\e[?25l   -> 1        # 进入 TUI 时隐藏光标
$\e[?25h   -> 0        # 退出时从不显示光标  ← BUG
$\e[?2004h -> 1        # 进入时开 bracketed paste
$\e[?2004l -> 0        # 退出时从不关闭      ← BUG
$\e[0m     -> 0        # 也不发 SGR reset
...M-BM-7 auto M-BM-7 /home/user^M^[[2A^[[3C   # 原始流最后是「上移2行/右移3列」，没有收尾
```

#### 复现命令（真实 shell 里的可见后果，实测）

```bash
export PATH=/home/user/.npm-global/bin:$PATH
{ sleep 1; printf 'dsh-tui --no-color\r'; sleep 20; printf '/quit\r'; sleep 3
  printf 'echo MARKER\r'; sleep 2; printf 'exit\r'; sleep 1; } \
 | COLUMNS=100 LINES=30 timeout 60 script -qec "bash --norc -i" /dev/null > /tmp/audit-bash.raw 2>&1
node /home/user/dsh-tui/test/replay.mjs /tmp/audit-bash.raw 100 30 | tail -8
```

回放（`/quit` 之后 bash 接手，提示符正好落在 TUI 光标停的位置）：

```
 ▱▱▱▱▱▱▱▱ · ctx 0/1.0M · 0% · tools 309
╭──────────────────────────────────────────────────────────────────────────────────────────────────╮
│ ❯bash-5.2$ echo MARKER for commands                                                             ⛶│   ← shell 提示符+回显打进输入框
MARKER─────────────────────────────────────────────────────────────────────────────────────────────╯   ← 命令输出压掉下边框
bash-5.2$ exith · auto · /home/user                                                                   ← 提示符压掉页脚，还搭着 auto · /home/user 残字
exit
```

原始字节里也能看到同一个证据：`.../home/user\r\x1b[2A\x1b[3C` 紧跟着 `bash-5.2$ echo MARKER\r\nMARKER\r\n`，**中间没有任何 `\x1b[0m\x1b[?2004l\x1b[?25h`**。

#### 根因判断

`lib/screen.js:86-98`：

```js
close() {
  if (this.disposed) return
  this.disposed = true                       // ← 先把 disposed 置真
  ...
  const tail = this.liveRows > 0 ? '\r\n' : ''
  this.write(`${ESC.reset}${ESC.bracketOff}${ESC.showCursor}${tail}`)  // ← 这里
  ...
}

write(chunk) {
  if (chunk === '' || this.disposed) return  // lib/screen.js:101：disposed 后一律丢弃
  this.out.write(chunk)
}
```

`close()` 自己把 `disposed = true`，再调 `this.write(...)`，于是**恢复序列 100% 被丢弃**；连 `tail`（收尾换行）也没发。`setRawMode(false)` 只恢复 termios，DECSET 25（隐藏光标）和 2004（bracketed paste）是终端模式，不会被 termios 恢复，因此一直留在「光标隐藏」状态，直到用户碰巧跑一个会重设它的程序。

#### 建议修法

1. `close()` 里先写恢复序列、再置 `disposed`；或者直接 `this.out.write(...)` 绕过 `write()` 的 guard：
   ```js
   const tail = this.liveRows > 0 ? '\r\n' : ''
   this.out.write(`${ESC.reset}${ESC.bracketOff}${ESC.showCursor}${tail}`)
   this.disposed = true
   ```
2. 加单测：`close()` 必须向 out 写出 `?25h` + `2004l` + 末尾 `\r\n`（当前 `eraseSequence` 有测试，`close` 没有）。
3. 建议 `tail` 用 `\r\n`（而不是只在 liveRows>0 时）保证 shell 提示符从新行开始。

---

### 问题 3. 活动区超过 `rows-1` 时从顶部静默裁剪：长输入丢上边框/上下文条，高菜单丢上边框

`[已复现]` 严重度：**中**

#### 复现命令 A（40 行粘贴，丢输入框上边框 + 前 14 行内容）

```bash
export PATH=/home/user/.npm-global/bin:$PATH
rm -f /tmp/audit-paste40.raw
payload=""; for i in $(seq -w 1 40); do payload="${payload}L${i}\n"; done
{ while [ ! -s /tmp/audit-paste40.raw ]; do sleep 0.1; done; sleep 2
  printf '\033[200~'; printf "$payload"; printf '\033[201~'; sleep 3; } \
 | COLUMNS=100 LINES=30 timeout 55 \
   script -qec "cd /home/user && env -u NO_COLOR dsh-tui >/tmp/audit-paste40.raw 2>/dev/null" /dev/null >/dev/null 2>&1
node /home/user/dsh-tui/test/replay.mjs /tmp/audit-paste40.raw 100 30
```

回放（`timeout` 124 属正常，最后一帧保留）：

```
  ndled catalog                                                        ← 上一帧留下的正文
│   L15                                                             ⛶│   ← 第一屏就看到「半个框」，没有 ╭ 上边框
│   L16 ...
...（L15–L40）
│                                                                   ⛶│
╰──────────────────────────────────────────────────────────────────╯   ← 下边框还在
 deepseek-flash · auto · /home/user
[cursor 27,3] [100x30]
```

`L01–L14` 和 `╭───...───╮` 被丢掉，上下文条也一起消失；编辑时前面 14 行既看不到、也没有滚动/行数提示。

#### 复现命令 B（80x24 + 20 条会话的 `/resume`，菜单丢上边框）

```bash
export PATH=/home/user/.npm-global/bin:$PATH
rm -f /tmp/audit-modal80.raw
{ while [ ! -s /tmp/audit-modal80.raw ]; do sleep 0.1; done; sleep 2; printf '/resume\r'; sleep 4; } \
 | COLUMNS=80 LINES=24 timeout 50 \
   script -qec "cd /home/user && env -u NO_COLOR dsh-tui --no-color >/tmp/audit-modal80.raw 2>/dev/null" /dev/null >/dev/null 2>&1
node /home/user/dsh-tui/test/replay.mjs /tmp/audit-modal80.raw 80 24
```

回放第一行直接是 `│ ❯ resume a session ...`，**没有 `╭` 上边框**，最后一行有 `╰` 下边框（24 行内容 > `rows-1 = 23`）。

#### 复现命令 C（不用启动 TUI，直接看阈值）

```bash
cd /home/user/dsh-tui && node --input-type=module -e "
import { TuiApp } from '/home/user/dsh-tui/lib/app.js'
import { createTheme } from '/home/user/dsh-tui/lib/theme.js'
const app = Object.create(TuiApp.prototype)
Object.assign(app, { theme: createTheme({ mode: 'none' }), term: { rows: 30, columns: 100 },
  modal: null, running: false, turnStartedAt: null, spinner: 0,
  usage: { input: 0, output: 0 }, pendingTools: [],
  selection: { provider: 'p', model: 'deepseek-flash' }, currentModel: null,
  cwd: '/home/user', toolCount: 309, contextLimit: 1000000 })
for (const n of [24,25,26,27,28,30]) {
  app.input = { buffer: Array.from({length:n},(_,i)=>'L'+(i+1)).join('\n'), cursor: 0 }
  const { lines, cursor } = app.liveRegion(100)
  console.log('inputRows=' + n, 'regionLines=' + lines.length,
    'first=' + JSON.stringify(lines[0].slice(0,16)), 'cursorRow=' + cursor.row)
}"
```

输出：

```
inputRows=24 regionLines=28 first="  ▱▱▱▱▱▱▱▱▱▱ · 0" cursorRow=2   # 正常：上下文条在
inputRows=25 regionLines=29 first="  ▱▱▱▱▱▱▱▱▱▱ · 0" cursorRow=2   # 正常
inputRows=26 regionLines=29 first="  ╭─────────────" cursorRow=1   # ← 上下文条被挤掉
inputRows=27 regionLines=29 first="  ❯ L1          " cursorRow=0   # ← 上边框也被挤掉
inputRows=28 regionLines=29 first="    L2          " cursorRow=0
inputRows=30 regionLines=29 first="    L4          " cursorRow=0
```

#### 根因判断

`lib/app.js:629-630`：

```js
const overflow = lines.length - maxRows
const final = overflow > 0 ? lines.slice(overflow) : lines   // 直接切掉前 N 行
```

`renderPromptBlock()`/`renderModal()` 不限制自身行数，`liveRegion()` 发现总高超过 `rows-1` 时**从顶部砍**，把「上边框、标题、最早几行输入/选项」优先丢掉；没有滑动窗口、没有 `… +N lines` 提示。26 行输入时连上下文条也会先被裁（`prefix` 的 `budget` 归零）。

#### 建议修法

- 输入框：把输入行做成「围绕光标的滑动窗口」，始终保留 `╭`/`╰`，被截掉的方向补一行 `… +N lines`；或限制框高并在框上角显示行数。
- 模态框：`maxRows` 不够时对选项做窗口（保留标题 + 当前选中项附近 + 底部快捷键行），不要丢 `╭`。
- `liveRegion()` 或各 renderer 里显式记录「被裁剪的行数」，让调用方（测试）可断言；补一条 `inputRows=27`、`modal lines > maxRows` 的单测。

---

### 问题 4. 输入光标固定偏左一列

`[已复现]` 严重度：**中**

#### 复现命令

```bash
export PATH=/home/user/.npm-global/bin:$PATH
rm -f /tmp/audit-cursor.raw
{ while [ ! -s /tmp/audit-cursor.raw ]; do sleep 0.1; done; sleep 2
  printf 'abc'; sleep 0.6; printf '\033[D\033[D'; sleep 1.5; } \
 | COLUMNS=100 LINES=30 timeout 40 \
   script -qec "cd /home/user && env -u NO_COLOR dsh-tui >/tmp/audit-cursor.raw 2>/dev/null" /dev/null >/dev/null 2>&1
tail -c 24 /tmp/audit-cursor.raw | cat -v
node /home/user/dsh-tui/test/replay.mjs /tmp/audit-cursor.raw 100 30 | sed -n '/╭/,/╰/p'
```

实际（`timeout` 124 正常）：

```
.../home/user^M^[[2A^[[4C            ← 光标列 = 4
│ ❯ abc ... ⛶│                       ← 文本从第 5 列（1-based）开始；正确位置应 ...^[[5C（列 5）
```

多行场景同样偏左：三行输入 `line1/line2/line3`，光标左移两次后原始字节是 `\x1b[2A\x1b[6C`，正确应为 `\x1b[7C`。

#### 根因判断

`lib/app.js:697`：

```js
return { lines, cursorRow: 1 + position.row, cursorCol: 3 + position.col }
```

输入框内容行是 `│` + `" ❯ "`（或 `"   "`）+ body，**body 从第 4 列（0-based）开始**；`cursorCol` 却按 `3 + col` 算，所有位置都左偏一列。空输入时光标停在 `❯` 后面的空格上而不是文本起点。

#### 建议修法

`cursorCol: 4 + position.col`；再加单测：`renderPromptBlock()` 返回的 `cursorCol` 对 `input='abc'`、`cursor=1` 应等于 5。

---

### 问题 5. `alt+enter` 被解码成 `escape` + `enter`：不是换行，而是直接提交

`[已复现]` 严重度：**中**

#### 复现命令（用 `/model` 代替真实消息，避免花模型调用）

```bash
export PATH=/home/user/.npm-global/bin:$PATH
rm -f /tmp/audit-alt.raw
{ while [ ! -s /tmp/audit-alt.raw ]; do sleep 0.1; done; sleep 2
  printf '/model'; sleep 0.8; printf '\033\r'; sleep 3; } \
 | COLUMNS=100 LINES=30 timeout 50 \
   script -qec "cd /home/user && env -u NO_COLOR dsh-tui >/tmp/audit-alt.raw 2>/dev/null" /dev/null >/dev/null 2>&1
node /home/user/dsh-tui/test/replay.mjs /tmp/audit-alt.raw 100 30 | grep -E "❯ /model|model:|usage:"
```

实际输出（说明 `/model` 被执行了 = 回车提交，而不是插入换行）：

```
❯ /model
· model: deepseek-flash on deepseek-official
· usage: /model <model-id> [reasoning-effort]
```

若 `alt+enter` 正常，屏幕上应该只是输入框长出第二行、什么都不执行。

#### 根因判断

`lib/keys.js:108-116`：

```js
if (rest.length === 1) break
const next = rest[1]
if (CONTROL[next] !== undefined || next === '\x1b') {   // ← 先判断控制字符
  events.push({ type: 'key', name: 'escape', ... })     //    CR/LF 是 CONTROL，所以 ESC+CR = esc + enter
  index += 1
  continue
}
events.push({ type: 'key', name: next, alt: true, ... })
```

真实终端的 `alt+enter` 就是 `ESC CR`；这里 `CONTROL['\r'] = 'enter'` 命中第一个分支，被拆成「escape 键（无操作）」+「enter（提交）」。`lib/app.js:760` 的 `if (event.alt === true) insertText('\n')` 成了死代码。后果：用户打多行 prompt 时按 alt+enter 会**把半截内容发给模型**。

#### 建议修法

在 `decodeKeys` 的 alt 分支里先特判回车：

```js
if (next === '\r' || next === '\n') {
  events.push({ type: 'key', name: 'enter', alt: true, ctrl: false, shift: false })
  index += 2
  continue
}
```

并补单测：`decodeKeys('\x1b\r')` 必须产出单个 `{name:'enter', alt:true}`。

---

### 问题 6. 流式输出从不显示：`liveText` / `liveReasoning` 只写不读

`[已复现]` 严重度：**中**（与 README「流式：正文与思考实时增量渲染」不符；长轮次里用户长时间只看到一个 spinner）

#### 复现

代码层（不用花钱）：

```bash
cd /home/user/dsh-tui && grep -n "liveText\|liveReasoning" lib/app.js
# 60/61 初始化，405/445/462/480/1059/1264 复位，474/477 累加 —— 没有任何渲染路径读取它们
```

采集层（真实模型调用证据）：`/tmp/audit/s8-run.raw`（1 次 `Run: echo audit-ok`，轮次约 78s）。按帧快照检查 12.08s–89.86s 的 675 帧：屏幕上只有 `◐ · Thinking · Ns` 工作行在变，**没有任何正文/思考增量**；直到 89.86s 才一次性 commit 完整答案 `audit-ok`（27 字节 commit + 828 字节活动区重绘）。

（复跑需要一次真实模型调用，可不跑；上面 `grep` 已能判定。）

#### 根因判断

`lib/app.js:460-491` `onStream()` 把 `text-delta` 累加进 `this.liveText`、`reasoning-delta` 累加进 `this.liveReasoning`，但 `liveRegion()`（`lib/app.js:605-642`）只拼 `renderWorking()` / `renderContextBar()` / `renderPromptBlock()`，从未引用这两个字段。答案要等 `session/event` 的 `assistant/message` 落定才整块 commit。

#### 建议修法

把 streaming 内容作为活动区的一部分渲染（例如工作行上方保留最多 N 行 `liveText`/`liveReasoning`，每帧随活动区擦除重绘；轮次结束/落定后清空并 commit 最终消息）。注意活动区行数预算（问题 3），以及 `showThinking` 折叠逻辑。

---

### 问题 7. 工具卡标题行可能超过终端宽度（不截断，被终端自然折行）

`[已复现]` 严重度：**低**

#### 复现命令

```bash
cd /home/user/dsh-tui && node --input-type=module -e "
import { renderItems } from '/home/user/dsh-tui/lib/render.js'
import { createTheme } from '/home/user/dsh-tui/lib/theme.js'
import { stringWidth } from '/home/user/dsh-tui/lib/ansi.js'
const theme = createTheme({ mode: 'none' })
const [line] = renderItems([{ kind: 'tool', name: 'bash',
  summary: 'echo ' + 'x'.repeat(140), status: 'ok', result: '' }], 100, theme)
console.log('width =', stringWidth(line))   // 152 > 100
"
```

#### 现象

`width = 152`。真实终端会把这一行折成两行，第二行从第 0 列顶格开始（没有工具卡缩进），看起来像残影/错位。正文、`notice`、`reasoning`、用户消息都 wrap 到宽度以内，只有工具卡标题（`renderTool` 的 `lines[0]`）和 error 行没有截断；`describeToolCall` 的上限是 160 字符，100 列终端必然溢出（MCP 长工具名更糟）。

#### 根因判断

`lib/render.js:176-182`：

```js
const summary = item.summary === '' ? '' : ` ${theme.fg(PALETTE.inactive)(item.summary)}`
const lines = [`${dot} ${name}${summary}`]        // ← 没有按 width 处理
```

结果行（` ⎿ ` gutter）有 `truncate(..., width-4)`，标题行没有。

#### 建议修法

标题行用 `truncate(..., width - 2)`，或超长 summary 折到下一行并保持 `  ` 缩进；error 行同样处理。补单测：`renderItems([tool], w)` 每行 `stringWidth <= w`。

---

### 问题 8. 工作行多一个分隔符：`◐ · Thinking · 0s`（README 是 `◐ Thinking · 12s`）

`[已复现]` 严重度：**低**

#### 复现命令

```bash
cd /home/user/dsh-tui && node --input-type=module -e "
import { TuiApp } from '/home/user/dsh-tui/lib/app.js'
import { createTheme } from '/home/user/dsh-tui/lib/theme.js'
const app = Object.create(TuiApp.prototype)
Object.assign(app, { theme: createTheme({ mode: 'none' }), running: true,
  turnStartedAt: Date.now(), spinner: 0, workingVerb: 'Thinking',
  usage: { input: 0, output: 120 }, pendingTools: [] })
console.log(JSON.stringify(app.renderWorking(100)))
"
# "◐ · Thinking · 0s · ↓120"    ← 月亮和 Thinking 之间多一个 " · "
```

#### 根因判断

`lib/app.js:647-654`：`parts` 里月亮、动词、耗时是三个独立元素，最后统一 `parts.join(' · ')`，于是 `◐ · Thinking`。README §界面 写的是 `◐ Thinking · 12s`。

#### 建议修法

前两个元素之间用空格连接（`parts[0] + ' ' + parts[1]`），其余仍用 ` · `；或把 `◐` 拼进 `verb` 字符串。

---

### 问题 9. 模态框光标停在底部提示行，而不是选项/文本框

`[已复现]` 严重度：**低**

#### 复现命令

```bash
export PATH=/home/user/.npm-global/bin:$PATH
rm -f /tmp/audit-modal-geom.raw
{ while [ ! -s /tmp/audit-modal-geom.raw ]; do sleep 0.1; done; sleep 2; printf '/resume\r'; sleep 4; } \
 | COLUMNS=100 LINES=30 timeout 50 \
   script -qec "cd /home/user && env -u NO_COLOR dsh-tui --no-color >/tmp/audit-modal-geom.raw 2>/dev/null" /dev/null >/dev/null 2>&1
node /home/user/dsh-tui/test/replay.mjs /tmp/audit-modal-geom.raw 100 30 | tail -4
# 最后一行提示： [cursor 28,2]  ← 落在 "↑↓ move · enter select · esc" 这一行左侧空白
```

菜单几何本身正常（100 列整宽、`esc` 取消后 24 行全部擦净、输入框原位重绘，无残影）；只是光标不在选中项上。`askText` 场景（`ask_user_question` 的自由回答）同样问题：光标不在输入值行。

#### 根因判断

`lib/app.js:742`：`return { lines, cursorRow: lines.length - 2, cursorCol: 2 }` —— 常量指到倒数第二行（快捷键提示）。

#### 建议修法

- 菜单：`cursorRow = 1 + detailRows + modal.index`（0=上边框，接着标题/详情/选项）；
- 文本框：指到值的那一行，`cursorCol = 4 + 值内偏移`；
- 只在菜单/文本框里让光标可见，其它情况 `col` 归 0 即可。

---

### 问题 10. 多行输入时 `⛶` 在每一行重复出现（疑似观感瑕疵）

`[已复现]` 严重度：**低**

#### 复现命令

```bash
export PATH=/home/user/.npm-global/bin:$PATH
rm -f /tmp/audit-multiline.raw
{ while [ ! -s /tmp/audit-multiline.raw ]; do sleep 0.1; done; sleep 2
  printf '\033[200~line1\nline2\nline3\033[201~'; sleep 1
  printf '\033[D\033[D'; sleep 2; } \
 | COLUMNS=100 LINES=30 timeout 50 \
   script -qec "cd /home/user && env -u NO_COLOR dsh-tui >/tmp/audit-multiline.raw 2>/dev/null" /dev/null >/dev/null 2>&1
node /home/user/dsh-tui/test/replay.mjs /tmp/audit-multiline.raw 100 30 | sed -n '/╭/,/╰/p'
```

输出：

```
╭──────────────────────────────────────────────────────────────────────────────────────────────────╮
│ ❯ line1                                                                                         ⛶│
│   line2                                                                                         ⛶│   ← 每行右边都多一个 ⛶
│   line3                                                                                         ⛶│
╰──────────────────────────────────────────────────────────────────────────────────────────────────╯
```

#### 根因判断

`lib/app.js:692`：`⛶` 拼在每一条内容行里，`rows.forEach` 时逐行重复。README 描述的单行框 `│ ❯ … ⛶ │` 看不出问题，多行就变成一列 `⛶`（3 行框 = 3 个）。

#### 建议修法

只保留首行（或末行）一个 `⛶`，其余行用等宽空格占位；如果它本来想表达「可展开/缩放」，多行时配合行数提示更合理。

---

### 问题 11. 宽度模型不一致：`layoutInput` 按 UTF-16 code unit 计宽，emoji/ZWJ 输入会多加行、光标大幅偏移；歧义宽字符有撑宽风险

`[已复现]`（emoji 部分）/ `[仅推测]`（CJK 终端歧义宽度部分）严重度：**低**（emoji 粘贴是边界输入；歧义宽度一旦命中会升级为「整行折行 + 擦除错位」）

#### 复现命令（逻辑层）

```bash
cd /home/user/dsh-tui && node --input-type=module -e "
import { layoutInput, cursorPosition } from '/home/user/dsh-tui/lib/app.js'
const s = '👨‍💻'.repeat(11)          // 11 个 ZWJ 连字，实际显示宽度 44 列
const rows = layoutInput(s, 94)
console.log('utf16 units:', s.length, 'display cols:', 44)
console.log('layoutInput rows:', rows.length, 'widths:', rows.map(r => r.width))
console.log('cursorPosition(end):', JSON.stringify(cursorPosition(rows, s.length)))
"
```

输出：

```
utf16 units: 55 display cols: 44
layoutInput rows: 2 widths: [ 94, 5 ]      ← 44 列本应 1 行，却因为按 UTF-16 单元计宽拆成 2 行
cursorPosition(end): {"row":1,"col":3}     ← 实际应在第 1 行第 44 列附近（4+44=48）
```

#### 现象（真实输入框）

同一段 emoji 粘进输入框后，框被拆成两行、而且在 `👨‍💻` 中间被切断（`👨` 落在第一行末尾、`💻` 落到第二行开头），光标原始字节是 `…\x1b[2A\x1b[6C`（列 6），而正确位置约在第 44 列：

```
│ ❯ 👨‍💻👨‍💻👨‍💻👨‍💻👨‍💻👨‍💻👨‍💻👨‍💻👨‍💻👨‍💻👨                                                    ⛶│
│   💻                                                                                            ⛶│
```

#### 根因判断

- `lib/app.js:1313` `layoutInput()` 用 `for (index...; buffer[index])` 按 **UTF-16 code unit** 遍历，`ch.codePointAt(0)` 对孤立代理项返回 `0xD83D/0xDC68` 等 > `0x2e7f` 的值 → 每个 emoji 被算成 **4 列**（两个代理项各 2），ZWJ 再算 1 列；而 `lib/ansi.js` 的 `codePointWidth()` 按码点算（emoji 2、ZWJ 0），`padTo()` 用的是 `stringWidth`。两边模型不一致，导致提前换行/光标错位。
- `lib/app.js:1326` `cursorPosition()` 又用 `> 0x2e7f ? 2 : 1` 的粗估，而不是 `codePointWidth`。
- `[仅推测]` `lib/ansi.js` 的 `WIDE` 表没有覆盖 East Asian **Ambiguous** 区间（`0x2600–0x27BF` 等）：`⛶`(U+26F6)、`❯`(U+276F)、`◐`(U+25D0) 是否占 2 列取决于终端/字体。若用户的 CJK 终端把 ambiguous 当 2 列，输入框内容行会比上/下边框多 1 列 → 行尾 `│` 折到下一行 → 活动区高度比 `liveRows` 多 1，`eraseSequence` 的上下移动会错一行，出现「残影/顶偏一行」。本环境没有真实 CJK 终端可验证，故标 `[仅推测]`。

#### 建议修法

- `layoutInput()` / `cursorPosition()` 改成按码点（`for...of`）遍历并统一调用 `lib/ansi.js` 的 `codePointWidth()`（或直接 `stringWidth` 前缀和）；补单测：`layoutInput('👨‍💻'.repeat(11), 94).length === 1`、`cursorPosition` 的列等于显示宽度。
- 若产品要照顾 CJK 终端，把 `WIDE` 表扩成可配置的「ambiguous 视为 2 列」档位（或至少对 chrome 里用到的符号改成 EAW=Narrow 的替代字形）。

---

## 4. 覆盖了、但没发现问题的场景（附证据）

### 4.1 启动首屏（开屏点阵字 + 输入框）

采集：`/tmp/audit-quit.raw`（启动后直接 `/quit`）。回放：

```
                      ✦ dsh-TUI 0.1.0

                      ██▀▀▄▄ ██▀▀▀▀ ██▀▀▀▀ ██▀▀▄▄ ██▀▀▀▀ ██▀▀▀▀ ██▀▀▀▀ ██  ██
                      ...（DEEPSEEK / HARNESS 6 列点阵，各 5 行，pad 22 列居中）
                      ██  ██ ██  ██ ██  ██ ██  ██ ██▄▄▄▄ ██▄▄▄▀ ██▄▄▄▀

                      deepseek-flash
                      从这里开始 · 直接输入任务，或 /help 看命令
                      会话 session-...
 ▱▱▱▱▱▱▱▱ · ctx 0 · tools 309                                    ← 上下文水合前
╭──────────────────────────────────────────────────────────────────────────────────────────────────╮
│ ❯ ask anything · /help for commands                                                             ⛶│
╰──────────────────────────────────────────────────────────────────────────────────────────────────╯
 deepseek-flash · auto · /home/user
[cursor 18,3] [100x30]
```

- 上下边框、内容行显示宽度都恰好 100（扫描器对全部帧校验通过）。
- `ctx 0` → 启动约 5s 后（模型列表请求 5s 超时返回时）`ctx 0/1.0M · 0%` 的水合刷新帧只重绘了第 16 行（frame diff：`changed=1`），活动区位置不变，无残字。
- 与 `docs/screenshot.png` 的布局一致：活动区紧跟正文，不是贴底（追加式模型的正常行为）。

### 4.2 `/help`（远超一屏，强制滚动，与活动区交错）

采集/复现命令见 §1.1 的模板（把 stdin 改成只发 `/help`）；上面 §1.1 命令执行后回放的最底部：

```
                      会话 session-...
❯ /help
────────────────────────────────────────────────────────────────────────────────────────────────────
· help                 show this help
...
· /plan                Enter or leave plan mode
────────────────────────────────────────────────────────────────────────────────────────────────────
· [llm-deepseek-api-key] model listing from https://api.deepseek.com/models failed (LlmError: DeepSe
  ek model listing request to https://api.deepseek.com/models timed out after 5000 ms); using the bu
  ndled catalog
 ▱▱▱▱▱▱▱▱ · ctx 0/1.0M · 0% · tools 309
╭──────────────────────────────────────────────────────────────────────────────────────────────────╮
│ ❯ ask anything · /help for commands                                                             ⛶│
╰──────────────────────────────────────────────────────────────────────────────────────────────────╯
 deepseek-flash · auto · /home/user
[cursor 27,3] [100x30]
```

- 24 行帮助（含 3 条 100 列分隔线）一次性 commit，期间活动区被擦除→整屏上滚→重绘；逐帧 diff 显示只有「内容整体上移 + 活动区重绘」，页脚以下从未出现旧框线残字。
- `rule` 行正好 100 列；`notice` 的续行也控制在 100 列（`wrapText(width-2)` + 2 列前缀）。
- 顺便验证了「stderr 改道」这条修复：模型列表失败的诊断以 `·` notice 出现，**没有原始 stderr 插入**把活动区顶下去。

### 4.3 `/sessions`（20 条、分两批提交）

同上模板加 `/sessions`（§1.1 命令）。回放尾部：

```
❯ /sessions
────────────────────────────────────────────────────────────────────────────────────────────────────
· session-...  12/5/2026, 10:55:53 PM  /home/user
...（20 条）
────────────────────────────────────────────────────────────────────────────────────────────────────
 ▱▱▱▱▱▱▱▱ · ctx 0/1.0M · 0% · tools 309
╭──────────────────────────────────────────────────────────────────────────────────────────────────╮
│ ❯ ask anything · /help for commands                                                             ⛶│
╰──────────────────────────────────────────────────────────────────────────────────────────────────╯
 deepseek-flash · auto · /home/user
```

- 会话列表分两次 commit（先 57B 的用户消息，后 2969B 的列表），每次 commit 都先擦活动区再写，帧扫描 0 异常；20 条全在，末尾分隔线后直接接活动区，无残字。

### 4.4 多行输入（bracketed paste 三行 + 左右移动 + `ctrl+l`）

见问题 4/10 的复现命令。结论：

- 输入框从 1 行长到 3 行（4 行 → 7 行活动区），左右移动只动光标；
- 上下边框/内容行显示宽度都恰好 100；
- `ctrl+l`（`\x0c`）触发 `reset()`：`2J + 全量重印` 后回放屏幕与重绘前逐像素一致（帧扫描 13 帧 0 异常）——说明「活动区 + 追加转录」的整体重印路径没有重复/漏行。

### 4.5 模态框几何与 `esc` 取消（无色模式）

见问题 9 的复现命令。

- 100x30 下 20 条会话的菜单 = 24 行，正好从正文末尾铺到屏幕最后一行；左右边框整宽 100，选中项 `❯` 高亮正常；
- `esc` 后菜单 24 行全部擦净，输入框在原位置重绘，无残留边框/文字；
- `/model`（无参）只写 notice，不弹模态，屏幕干净。
- 注意：**这些只在 `--no-color`/无色模式成立**；着色模式会在打开菜单瞬间崩溃（问题 1）。

### 4.6 运行中（真实模型轮次，1 次调用）

`Run: echo audit-ok`，约 78s（本机模型较慢）。关键帧：

```
[t≈12s 提交后]                       [t≈58s 工具调用]                    [t≈90s 收尾]
❯ Run: echo audit-ok                 ❯ Run: echo audit-ok                ❯ Run: echo audit-ok
◐ · Thinking · 0s                    • bash echo audit-ok                 • bash echo audit-ok
 ▱▱▱▱▱▱▱▱ · ctx 0/1.0M · 0%…        ⎿ audit-ok                           ⎿ audit-ok
╭──────…──────╮                     ◓ · Thinking · 47s · ↓120            audit-ok
│… ask anything … ⛶│                 ▱▱▱▱▱▱▱▱ · ctx 3.9k/1.0M · 0%       ▱▱▱▱▱▱▱▱ · ctx 3.9k/1.0M · 0%
╰──────…──────╯                     ╭──────…──────╮                     ╭──────…──────╮
 deepseek-flash · auto · /home   …   │… ask anything … ⛶│              │ ❯ ask anything … ⛶│
```

- 工作行出现/更新/消失、工具卡出现、上下文条数值刷新（`ctx 0 → 3.9k`），全程 680 帧不变量扫描 **0 异常**（页脚以下无残字、框线整宽、无孤立框行）；
- 工具卡 `• bash echo audit-ok` / 详情 `  Run echo audit-ok` / 结果 ` ⎿ audit-ok` 缩进正确；
- 轮次结束后工作行擦除、活动区缩回 5 行，无「Working」残字。

### 4.7 80x24

启动、`/help`、`/model` 均在 80 列下整宽（框线恰好 80、页脚截断到 80），逐帧扫描 14 帧仅 1 帧异常（即问题 3 的 20 项菜单丢上边框），其余 0 异常。

### 4.8 resize（补充）

`100x30 → 80x24 → 100x30 → 70x20`，每次 SIGWINCH 后 TUI 发 `\x1b[2J\x1b[H` 并重印全文；回放（含尺寸切换）在每次 resize 后都是干净整屏、无重复/残行。局限：回放器不模拟真实终端的 scrollback reflow，只能证明「app 侧重印逻辑干净」。

---

## 5. 总表

| # | 问题 | 严重度 | 状态 | 建议动作 |
| --- | --- | --- | --- | --- |
| 1 | 着色模式下任何模态框（`/resume`、审批、提问）崩溃 `exit 1` 且无错误输出 | **高** | [已复现] | `PALETTE` 补 `permission`；`theme.fg` 对未知色降级；补 `mode:'256'` 模态单测；fatal 诊断绕开 stderr 路由 |
| 2 | 退出不复原终端：光标保持隐藏、bracket paste 未关、无收尾换行，shell 提示符打进输入框 | **高** | [已复现] | `close()` 先写 `reset/bracketOff/showCursor/tail` 再置 `disposed`；补 `close()` 单测 |
| 3 | 活动区超高时从顶部静默裁剪（长输入丢上边框/上下文条；高菜单丢上边框） | 中 | [已复现] | 输入行/选项做滑动窗口并保留 `╭╰`，补 `… +N lines` 提示；补溢出单测 |
| 4 | 输入光标固定偏左 1 列 | 中 | [已复现] | `cursorCol: 4 + position.col` |
| 5 | `alt+enter` 被解码成 `esc`+`enter`，直接提交而非换行 | 中 | [已复现] | `decodeKeys` 对 `ESC CR/LF` 产出 `enter alt:true`；补单测 |
| 6 | 流式正文/思考从不渲染（`liveText/liveReasoning` 只写不读） | 中 | [已复现] | 把 streaming 内容纳入活动区渲染，落定后再 commit |
| 7 | 工具卡标题行可能超过终端宽度（不截断，终端自然折行） | 低 | [已复现] | `renderTool` 标题/错误行 `truncate` 到 width |
| 8 | 工作行多一个 ` · `：`◐ · Thinking · 0s`（README 为 `◐ Thinking · 12s`） | 低 | [已复现] | 月亮与动词之间用空格，其余用 ` · ` |
| 9 | 模态框光标停在底部提示行（菜单/文本框都不到选中项） | 低 | [已复现] | 菜单指向选中项、文本框指向值行 |
| 10 | 多行输入时 `⛶` 每行重复（一列 `⛶`） | 低 | [已复现] | 只保留首/末行，或换成有意义的滚动指示 |
| 11 | 宽度模型不一致：`layoutInput` 按 UTF-16 单元计宽（emoji/ZWJ 多加行、光标偏移）；歧义宽字符有撑宽风险 | 低（命中歧义宽度时升为高） | [已复现]（emoji）/ [仅推测]（歧义宽度） | 统一走 `codePointWidth()`；WIDE 表补 Ambiguous 档位并实测 CJK 终端 |

---

## 6. 限制与说明

1. **颜色模式**：审计 shell 是 `TERM=dumb`、`NO_COLOR=1`，且任务模板把 stdout 重定向成文件，`detectColorMode()` 会选 `none`。要复现问题 1 必须显式 `DSH_TUI_COLOR=256`（或真彩色环境）；无色模式下同一段模态渲染是正常的，这正是现有单测没抓到它的原因。
2. **回放器**：`test/replay.mjs` 会把 CJK 当 1 列、且没有 DEC pending-wrap。报告中的屏幕片段都只含 ASCII/框线行，两个回放器结果一致；含 CJK 的行（开屏 tagline）请以真实终端截图为准。
3. **真实模型调用**限 2 次：1 次完整的 `Run: echo audit-ok`（问题 6 的证据，`/tmp/audit/s8-run.raw`），1 次是 resize 采集里误把多行内容提交、随后被 `SIGTERM` 打断的轮次（未用于结论）。
4. **resize** 只验证了 app 侧重印（`2J` + 全量重印），未模拟终端 reflow；真实终端缩窗时滚回区行为不在本次结论内。
5. **真实 CJK 终端未覆盖**：`⛶`/`❯`/`◐` 等 East-Asian-Ambiguous 字符是否占 2 列取决于终端/字体；本环境没有可用的 CJK 终端模拟器，故问题 11 的歧义宽度部分只能标 `[仅推测]`，建议 lead 在 xterm/Windows Terminal 中把 `LANG=zh_CN.UTF-8` 实测一次。
6. 未覆盖：滚动历史里的拷贝/搜索、鼠标事件、`SIGINT`（明确禁止）、审批弹窗的完整交互（会崩在问题 1，所以只验证了崩溃路径）。

## 7. 附录：本次用的临时工具（可选）

不在仓库里，均在 `/tmp`（本次会话期间有效；不随报告提交）：

- `/tmp/audrive.py`：可控 pty 驱动，按计划送键、可中途 `TIOCSWINSZ`+`SIGWINCH`，同时记录 `<raw>.ts`（BOOT/IN/OUT/RESIZE/EXIT 时间线）。
- `/tmp/replay2.mjs`：宽字符正确的回放器，支持 `--at <t>`（取某时刻屏幕）、`--diff`（逐 burst 变化行）、`--rows`（只打印指定行）。
- `/tmp/scan-frames.mjs`：逐帧不变量扫描（框线宽度、框内 `│…│`、页脚以下残字、孤立框行、多上下文条/工作行）。

如需把「逐帧扫描」固化进仓库测试，可把三者精简后放进 `test/`（本次按约定没有改 `lib/` 与 `test/`）。
