# 视觉保真度审计：本移植 vs 上游 dsh-TUI

**总评：调色板和字形表是 100% 干净的搬运，但"把它们摆到屏幕上"的三块手艺都掉了档——综合保真度约 66%。最需要改的三处：(1) 输入框画法整个错形状（多画了左右竖线、多出 placeholder、`❯` 前多一个空格）；(2) 开屏大字的渐变方向是纵向逐行，上游是横向逐列，且第二行终点色和字距都错了；(3) 工具卡的 title 用了暗灰 `inactive`，上游用最亮的 `text`。**

---

## 0. 取证口径（先读这一节，否则下面的 hex 会看错）

1. **进镜像**：`/tmp/dsh-tui-ref`（只读）。上游 `src/theme.ts` 的 `darkTheme`（第 329–416 行）是 dark 调色板唯一权威。
2. **SVG 录制 `docs/assets/readme/preview-zh.svg` 是 light 主题**。根节点 `<rect width="907.5" height="756" fill="#ffffff"/>`，且 `accent` 格值 `#3f6cc4` 正好等于 `lightTheme.accent`（`theme.ts:522`）。所以 **SVG 的 hex 只用来定"角色"，不能当 dark hex 用**。对应关系（已与 `lightTheme` 逐键核对）：

   | SVG hex | light 主题 token | → dark 主题 token（真值） |
   |---|---|---|
   | `#333333`（录制器把默认前景归一化） | `text` `#343945` | `text` `#E8E6E0` |
   | `#8991a0` | `inactive` `#8991A0` | `inactive` `#8D95A6` |
   | `#626978` | `inactiveShimmer` `#626978` | **`inactiveShimmer` `#AAB2C2`** |
   | `#abc2ec` | `promptBorder` `#ABC2EC` / `accentShimmer` | `promptBorder` `#55606F` / `accentShimmer` `#ABC2EC` |
   | `#3f6cc4` | `accent` / `activity` `#3F6CC4` | `accent`/`activity` `#7DA1DE` |
   | `#1e5feb` | `ignition` `#1E5FEB` | `ignition` `#82B9FF` |
   | 蓝白渐变终点 `#d3e1fe` | — | 常量 `PALE` `#D7E4FF`（`shimmer.ts:25`） |

3. **SVG 录制的是 0.10.2 期的旧开屏布局**，与当前源码有 3 处已确认的版本差：① 两行大字之间**没有**空行（当前源码 `LogoV2.tsx:703` 有 `<Box height={1} />`）；② 两行字距都是 1（当前 `solveTagline` 解出 1/2）；③ 两行左缘对齐（当前等宽契约下 painted 都 = 56，也是左缘对齐，结果相同）。
   → **结论：结构/颜色/字距一律以源码为准，SVG 只用于交叉验证"格位、字符、行序、居中规则"这些不随版本变的部分。**

---

## 1. 主表

### 1.1 调色板

| 项目 | 上游（值 + 出处） | 我们（值） | 影响 | 建议改法 |
|---|---|---|---|---|
| 核心 19 个 token | `text #E8E6E0` `accent #7DA1DE` `accentShimmer #ABC2EC` `inactive #8D95A6` `subtle #5E6673` `promptBorder #55606F` `promptBorderShimmer #7DA1DE` `success #82B89D` `error #DA8A93` `warning #D8B270` `merged #B3A0D4` `toolNameExec #56B6C2` `toolNameMutate #E5C07B` `toolDotExec #7FAE99` `toolDotRead #82B8C7` `toolDotWrite #B3A0D4` `toolDotWeb #7DA1DE` `toolDotTask #D194AE` `suggestion #ABC2EC`（`theme.ts:332–381`） | 同左，**19/19 逐字节相同**（`lib/theme.js:12–42`，已脚本比对） | — | 不用改。这是全篇最干净的一项。 |
| `inactiveShimmer` | `#AAB2C2`（`theme.ts:347`）——**页脚三段（model/effort/cwd）的主色**（`StatusLine.tsx:521,344,615–624`） | **没有这个 token** | 高 | 在 `PALETTE` 里加 `inactiveShimmer: '#AAB2C2'`，页脚三段改用它（见 1.4） |
| `activity` | `#7DA1DE`（`theme.ts:336`）——开屏第二行渐变的**起点**（`LogoV2.tsx:302,567`） | 没有 | 高 | 加 `activity: '#7DA1DE'`（dark 下与 accent 同值，但语义分开后才能照抄上游两行端点） |
| 上下文条五段色 | `contextBarSystem #22305F` `contextBarPrompt #2B3D78` `contextBarAssistant #344A92` `contextBarThinking #4D6BFE` `contextBarTools #5A7CFF`（`theme.ts:316–322`），自由段填充 `#E8E8E8` / 读数 `#4A4A4A`（`screens/StatusMetrics.ts:138–139`） | 只有 `barFill #7DA1DE` + `barTrack #3C414B`（`lib/theme.js:39–40`） | 高 | 见 1.5：把 `barFill/barTrack` 换成上面 5+2 个常量 |
| `ignition` / `ignitionDim` | `#82B9FF` / `#1B1E28`（`theme.ts:388–389`）——输入框扫光、`❯` 提示符色（SVG `(2,37)` 取到 `#1e5feb` = light `ignition`） | 没有 | 中 | 加两个 token；`❯` 改用 `ignition`（dark `#82B9FF`），现在是 `accent` |
| 工具名默认色 | `toolNameColor()` 的兜底是 **`accent`**（`AssistantToolUseMessage.tsx:328`） | 兜底是 `inactive`（`lib/theme.js:137`） | 中 | `default: return { name: PALETTE.accent, dot: PALETTE.success }` |
| `task` 类工具名色 | 名字只有 mutate/exec/other 三档，`task` 落 other → `accent`（`AssistantToolUseMessage.tsx:316–328`）；只有 **dot** 才有 task 档 `toolDotTask`（`ToolUseLoader.tsx:30–47`） | `task` 的名字色给了 `toolDotTask #D194AE`（`lib/theme.js:136`，玫瑰色） | 中 | `case 'task': return { name: PALETTE.accent, dot: PALETTE.toolDotTask }` |
| 真彩降级 | 在已知真彩宿主（VS Code/Cursor/code-server 靠 `TERM_PROGRAM`、Windows Terminal 靠 `WT_SESSION`）把 chalk level 从 2 **提升到 3**，tmux 另做 truecolor 透传（`ink/colorize.ts:23–40`） | `detectColorMode()` 只看 `COLORTERM` / `TERM`（`lib/theme.js:70–80`）；Windows Terminal 不设 `COLORTERM` → 掉到 `'256'`，19 个 hex 全走自写最近色近似 | 中 | `detectColorMode` 补两条：`process.env.WT_SESSION` 或 `process.env.TERM_PROGRAM` 含 `vscode` / `cursor` / `windsurf` → `'truecolor'`（与上游 boost 同一判据） |

### 1.2 字形表（`BOLD_GLYPHS` / `CLASSIC_GLYPHS`）

| 项目 | 上游 | 我们 | 影响 | 建议改法 |
|---|---|---|---|---|
| BOLD 18 个字母图形 | `splashFonts.ts:80–105`，6 列 × 5 行，透明格写 `·` | `lib/bigfont.js:11–30`，**18/18 逐字符相同**（脚本比对，含 `·` 位置） | — | 不用改 |
| CLASSIC 18 个字母图形 | `splashFonts.ts:109–131`，5 列 × 5 行 | `lib/bigfont.js:34–53`，**18/18 相同** | — | 不用改 |
| fallback 空心块 | `BOLD_FALLBACK` `['▄▄▄▄▄▄','██··██','██··██','██··██','▀▀▀▀▀▀']`（`:106`）/ `CLASSIC_FALLBACK`（`:132`） | 两副表的 fallback **逐字符相同**（`lib/bigfont.js:56–58`） | — | 不用改 |
| 多出的 `T` 字形 | 上游**没有** `T`（`splashFonts.ts` 的 BOLD/CLASSIC 表里都没有），遇到 T 会走 fallback 空心块 | `BOLD.T` / `CLASSIC.T` 各一行自造字形（`lib/bigfont.js:29,53`） | 低 | 要么删掉两行 `T`（对齐 fallback 行为），要么留着但知道它不是上游字形（`DEEPSEEK`/`HARNESS` 都用不到 T，不影响开屏） |
| **两行标题字距** | `solveTagline(6,'DEEPSEEK','HARNESS')` → **topKerning=1, bottomKerning=2, bottomIndent=0**，两行 `paintedWidth` 都 = 56（等宽契约，`splashFonts.ts:11,276–342,368`） | `wordRows()` 对两行**统一用一个空格**（`lib/bigfont.js:74`） | **高** | `wordRows()` 加 kerning 参数：DEEPSEEK 用 `kerning=1`，HARNESS 用 `kerning=2`。像素后果：上游 ink 55 vs 54（两行几乎等宽），我们 55 vs **48**（第二行短 7 列，品牌块看起来"上宽下窄"） |
| classic 字距 | `solveTagline(5,…)` → **2 / 3**，painted 都 = 56 | 同样 1/1（ink 47 vs 41） | 中 | 同上，classic 用 2/3 |
| 透明格转空格 | `renderBigText` 把 `' '` 和 `'·'` 都当空白（`bigfont.ts:113–122`） | `row.replaceAll('·',' ')`（`lib/bigfont.js:107`） | — | 等价，不用改 |

### 1.3 开屏页（hero）

| 项目 | 上游（值 + 出处） | 我们（值） | 影响 | 建议改法 |
|---|---|---|---|---|
| **渐变方向** | **横向逐列**：`t = x/(width-1)`，同一行内从左到右插值（`bigfont.ts:104–112`） | **纵向逐行**：`t = index/4`，一行一个颜色（`lib/bigfont.js:104`） | **高** | `paintWord()` 改成按列着色：第 5 行里每个字符单独算 `t = col/(cols-1)` 后 `fg()`。字符串拼接可以按「同色连续段」合并，别一个字符一个 SGR（上游 `emit()` 就是这么做的，`bigfont.ts:104–121`） |
| 第一行端点（DEEPSEEK） | `from = wordmarkRGB = theme.accent` → `to = taglineRGB = theme.activity`（`LogoV2.tsx:301–303,556–564`）。dark 下 accent == activity == `#7DA1DE` → **第一行其实是纯色**（SVG `(44,3)…(90,7)` 全 `#3f6cc4` 可证） | `accentShimmer #ABC2EC → accent #7DA1DE`（`lib/render.js:220`） | 高 | 改 `from: PALETTE.accent, to: PALETTE.activity`（dark 下等于纯色 `#7DA1DE`） |
| 第二行端点（HARNESS） | `from = activity #7DA1DE` → `to = PALE #D7E4FF`（`LogoV2.tsx:565–571`；`shimmer.ts:25`）。SVG 实测最右缘落在 `#d3e1fe`（`(84,8/10/12)`），未到端点是因为 `t` 按含尾字距的 width 归一化 | `accent #7DA1DE → toolDotRead #82B8C7`（`lib/render.js:221`） | 高 | 改 `to: '#D7E4FF'`（常量 `PALE`）。现在是**青蓝**收尾，上游是**近白蓝**收尾，第二行整体亮度低两档 |
| 扫光高光 | 8 列宽高光带 `flash = FLASH #C6D8F8`，按 `stepMs=60` 从左扫到右，`cycle = width + 16`（`bigfont.ts:35–36,82–95`；`shimmer.ts:27`） | 无动画 | 中 | 静态帧可不管；要动就按 `sweepStart = floor(t/60) % cycle - 8`，窗口内 `interpolate(color, FLASH, pulse)` |
| 行序（当前源码） | 标题 / DEEPSEEK 5 行 / **空 1 行** / HARNESS 5 行 / model 行 / cwd 行 / tip 行（`LogoV2.tsx:688–733`，空行在 `:703`） | 标题 / **空 1 行** / DEEPSEEK 5 / HARNESS 5 / **空 1 行** / model / tagline / tip（`lib/render.js:216–227`） | 中 | 把标题后那个 `rows.push('')` 删掉，改在两行大字之间加一个 `''` |
| 版本行 | `sweep('✦ dsh-TUI', accent→accentShimmer)` + `<Text dimColor>{'  v' + VERSION}</Text>`：**两个空格 + `v` 前缀 + dim**（`LogoV2.tsx:687–690`）。SVG：`✦ dsh-TUI` 占 `(44,2)–(52,2)`（bold），`v0.10.2` 从 `(55,2)` 起，色 `#8991a0` | `✦ dsh-TUI 0.1.0`：单空格、无 `v`、整行同色 `accent`（`lib/render.js:216`） | 中 | `const title = '✦ dsh-TUI'`，输出 `${fg(accent)(title)}${theme.dim('  v' + version)}`（注意两个空格） |
| model 行 | `{model}`（默认 `text` 色）+ `<Text dimColor>{' · ' + capitalize(effort) + ' effort'}</Text>`（`LogoV2.tsx:722–725`）→ 例 `deepseek-flash · Max effort`；SVG `(44,13)` 起 model=`#333333`，`(59,13)` 起 `· Max effort`=`#8991a0` | 只有 `deepseek-flash`，**没有 ` · Max effort`**；effort 只出现在页脚（`lib/render.js:227`） | 中 | 补一段 dim 文本：`' · ' + cap(effort) + ' effort'`（首字母大写 + 字面 ` effort`） |
| cwd 行 | `<Text dimColor>{cwd}</Text>`（`LogoV2.tsx:726–728`）；SVG row14 原为 cwd，录制时被替换成欢迎语 `欢迎使用 dsh-TUI · 从这里开始`（SVG desc 明说「目录标签替换为欢迎语」） | 换成自定义 tagline（`从这里开始 · 直接输入任务，或 /help 看命令`）+ 单独一行 `会话 session-…` | 低（产品差异） | 建议保留我们的文案，但**颜色用 `theme.dim(...)`**，别用 `subtle`——SVG row14 是 `inactiveShimmer` 级，不是最暗档 |
| tip 行 | `dim('提示：')` + 正文（默认 `text`） + `dim(' · /tips 更多技巧')`（`LogoV2.tsx:729–733`）；SVG row15：`(44..48)` dim、`(50..87)` `#333333`、`(90..104)` dim | `subtle` 整行（`lib/render.js:228`） | 低 | 前缀/后缀用 `dim`，中间正文用默认色；前缀字面量 `提示：`，后缀 `' · /tips 更多技巧'` |
| 居中规则 | `alignItems="center"` 时**整块**居中：外层列盒居中 header 行，header 行内文字列各行**共享同一左缘**（`LogoV2.tsx:593–604`）；阈值判据用**含尾字距的 paintedWidth = 56**（`splashLayout.ts:44–49`） | 每行套同一个 `pad`，`pad = floor((width - wordWidth('DEEPSEEK'))/2)`，`wordWidth` = 55（`lib/render.js:232`） | 低 | 块级居中做法正确，只需把 `logoWidth` 从 55 改成 56（含尾字距），免得多窄终端差 1 列 |
| 页边距 | `PageMargin` 默认 `normal` = **左右各 2 列、上下各 1 行**（`PageMargin.tsx:24–28`）；SVG 里内容从 x=2 起、输入框横跨 2..107（106 列） | **无页边距**，输入框 0..109（110 列） | 中 | 在 live region 与 hero 行前统一加 2 列左缩进、宽度减 4（并保证右边不溢出） |
| 窄终端降级阶梯 | ①鲸鱼+大字 ②只大字 ③只鲸鱼 ④一行纯文字，阈值按 painted 宽算（`splashLayout.ts:26–58`） | bold 放不下 → classic → 一行 `DEEPSEEK HARNESS`（`lib/render.js:210–214`） | 低 | 我们没有鲸鱼，②→④ 的阶梯已经够用，可不动 |

### 1.4 输入框

| 项目 | 上游（值 + 出处） | 我们（值） | 影响 | 建议改法 |
|---|---|---|---|---|
| **边框形状** | **只有顶/底两条横线，没有左右竖线**：`BorderRow` 分别画 `╭`+`─`*midWidth+`╮` 与 `╰`+`─`*midWidth+`╯`，中间行只放 `children`（`EffortInputBorder.tsx:9,100–140`）；`midWidth = columns - 2` | 内容行左右各画一个 `│`（`lib/app.js:692`） | **高** | 内容行去掉首尾的 `paint('│')`，只保留 `head + body + '⛶'`，总宽 = `inner`（= width-2） |
| 左右内边距 | `❯` 紧贴内容区第 **0** 列：SVG `data-cell (2,37)` = `❯`；`❯ ` 共 2 列，正文从内容区第 2 列起（typing 帧 `data-cell (4,37)` 起是 `你`） | ` ${caret} ` = 前导 1 空格 + ❯ + 1 空格（`lib/app.js:688`），光标列算成 `3 + col`（`lib/app.js:697`） | 高 | 改成 `${fg(ignition)('❯')} ` （无前导空格），光标列 = `2 + col`（去掉 `│` 后内容区从 0 起，`❯ ` 占 2 列） |
| 右上角图标 | `⛶`（U+26F6）在**内容区最后一列**：SVG `data-cell (107,37)`，色 `#8991a0`(=dim)；静止 `dimColor`，hover 才 `bold + promptAccent`；为它预留 2 列（`PromptInput.tsx:4804–4812,4787–4797`） | `⛶` 紧贴正文后、**后面还跟一个 `│`**（`lib/app.js:692`），色 `subtle` | 中 | 内容行改成 `head + body(+右侧填满空格) + theme.dim('⛶')`，`⛶` 落在最后一列 |
| **空输入 placeholder** | **故意不画任何 placeholder**："The empty input deliberately shows NO placeholder text"（`PromptInput.tsx:394–398`）；空输入时只留一个空白光标格（`:4770–4774`） | 画 `ask anything · /help for commands`（`lib/app.js:690`） | **高** | 删掉 placeholder 分支，空输入时 body 就是 `' '.repeat(textWidth)`；`/help` 提示交给 hero 的 tip 行 |
| 边框色 | 静止 = `promptAccent` = `promptBorder`（`#55606F`），plan 模式 = `planMode`，会话色可覆盖（`PromptInput.tsx:3695,4402`）；**运行中不变色**（只有切最高 effort 档时才有一段 2s 的点焰扫光，`EffortInputBorder.tsx:13–28`） | `running ? promptBorderShimmer : promptBorder`（`lib/app.js:680`） | 中 | 静止/运行统一用 `promptBorder`；要保留"在跑"的视觉信号，另加扫光而不是整框变色 |
| 页脚结构 | ` {model} · {effort} · {cwd}`，**1 个前导空格**，分隔符 ` · `；effort **小写**（SVG row39：`(3..16)` model、`(18)` `·`、`(20..22)` `max`、`(24)` `·`、`(26..)` cwd） | 同结构，effort 也是原值（`lib/app.js:701–707`） | — | 结构对，只改颜色（下一行） |
| 页脚配色 | 三个值都用 **`inactiveShimmer`**（`StatusLine.tsx:521–522` model、`:344` effort、`:615–624` cwd），分隔符 ` · ` 用 `inactive`→ dark 即值 `#AAB2C2` / 点 `#8D95A6`；SVG 实测值 `#626978` / 点 `#8991a0`，正是 light 的 `inactiveShimmer`/`inactive` | `model` 用 `inactive`、`effort`/`cwd` 用 `subtle`、点用 `subtle`（`lib/app.js:706`）——**模型最亮、点最暗，与上游正好相反** | 中 | 三个值统一 `fg(PALETTE.inactiveShimmer)`，` · ` 用 `fg(PALETTE.inactive)` |
| 页脚 effort 大小写 | 页脚原样小写 `max`（SVG `(20..22)`）；开屏那行才 `Max effort` | 原样（`currentModel.reasoningEffort`） | — | 保持原样即可，注意**不要**在页脚做 capitalize |

### 1.5 上下文条

上游是**两件不同的东西**，我们只做了半个替代品：

**(a) 输入框上方一行"已加载上下文"摘要** —— 我们完全没有。

| 项目 | 上游（值 + 出处） | 我们 | 影响 | 建议改法 |
|---|---|---|---|---|
| 该行整行 | `{open?'▼':'▶'} ` + dim `（Ctrl+P` + `{ 展开 / 折叠}` + `）` + ` ` + `已加载上下文` + ` · ` + 分段统计（`LoadedContextPanel.tsx:69`）；分段=系统提示词 N 段 / 工作区指令 ×N / 运行时上下文 N 项 / 技能 N / 工具 N，只列非空组（`utils/loaded-context.ts:26–35`） | **没有这一行** | 高 | SVG frame0 row20 逐格可证格位：`(3)`=`▶`(text 色)、`(5..18)`=`（Ctrl+P 展开）`(dim)、`(21..32)`=`已加载上下文`(text)、`(34)`=`·`、`(36..)` 各段。注意括号是**全角 `（`**、展开提示带前导空格。数据我们已有（`toolCount`、`contextLimit`），补这一行成本最低 |
| `▶` / `▼` | 展开/折叠指示，色为默认 `text` | 无 | 中 | 同上 |

**(b) 页脚分段彩色条** —— 我们做了个字符进度条替代。

| 项目 | 上游（值 + 出处） | 我们 | 影响 | 建议改法 |
|---|---|---|---|---|
| 填充方式 | **五段背景色块**（`backgroundColor`，无任何字形），顺序 system→prompt→assistant→thinking→tools，色 `#22305F/#2B3D78/#344A92/#4D6BFE/#5A7CFF`（`ContextBarView.tsx:79–101`；`StatusMetrics.ts:55–62`） | `▰`×filled + `▱`×(8-filled)，前景色 `barFill #7DA1DE` / `barTrack #3C414B`（`lib/app.js:665`） | 高 | 用 `\x1b[48;2;r;g;bm … \x1b[49m` 填背景块；至少先给我们有数据的四段（system/prompt/assistant/tools），thinking 缺数据就跳过 |
| 自由段 | 剩余列填 `#E8E8E8`，文字 `#4A4A4A`（`StatusMetrics.ts:138–139`） | 用 `▱` + `#3C414B`（= `rate_limit_empty`，借错语义） | 中 | 自由段改背景 `#E8E8E8` + 前景 `#4A4A4A` |
| 读数 | **右对齐在自由段内部**，最长形 `13k/64k 19.5%`，放不下退化成 `19.5%`（`StatusMetrics.ts:192–199`，`rightAlignBarText`） | 条外拼接 `ctx 8.0k/1.0M · 6% · tools 309`（`lib/app.js:666–671`） | 中 | 读数塞进自由段右端；格式 `{used}/{window} {pct}%`，百分比**一位小数**；去掉 `ctx ` 与 ` · tools N` 前缀（工具数属于 (a) 那行） |
| 压力变色 | ≥80% `warning`、≥95% `error`（`ContextBarView.tsx:76–78,105`，`contextPressureStep`） | 无 | 低 | 读数颜色加两档阈值 |

**关于第 5 项该不该改——建议：改，但只改 60%。**
- 必改：① 字符条 → 背景色条（只动 `renderContextBar` 一个函数，视觉跳变最大）；② 读数格式与位置对齐上游。
- 可不改：五段分解。我们的数据源没有 content-type 分解，硬编会造成假数据；先做"已用=一种色 + 自由段浅灰"的两段版本，观感已经与上游同族。
- 建议另补 (a) 那一行，因为它才是"上游在输入框上方的那条上下文信息"，且我们的数据够。

### 1.6 工具卡

| 项目 | 上游（值 + 出处） | 我们（值） | 影响 | 建议改法 |
|---|---|---|---|---|
| 运行中 dot | `●`（macOS `⏺`）**不给主题色**（继承默认前景），并**闪烁**：亮时 `●`、灭时 `' '`（`ToolUseLoader.tsx:62,72`、`figures.ts:7`） | `●` 固定 `warning #D8B270` 琥珀色，不闪（`lib/render.js:174–177`） | 中 | 去掉 warning 色（用默认前景）；闪烁用 `Date.now()/500 % 2` 交替 `●`/`' '` |
| 完成 dot | `•`（U+2022）+ **类别色**（`ToolUseLoader.tsx:71,47`、`figures.ts:14`） | `•` + 类别色 ✓（`lib/render.js:178`） | — | 不用改 |
| 失败 dot | `✗`（U+2717）+ `error` 色（`ToolUseLoader.tsx:63–69`、`figures.ts:16`） | `✗` + `error` ✓ | — | 不用改 |
| dot 列宽 | dot 盒 `minWidth={2}`，即 dot + 1 空格，名字从第 2 列开始（`ToolUseLoader.tsx:65,75`） | `${dot} ${name}` = 2 列 ✓ | — | 不用改 |
| 工具名 | `bold` + 类别色（`AssistantToolUseMessage.tsx:1012`） | `bold` + 类别色 ✓（`lib/render.js:179`） | — | 不用改（按 1.1 修 other/task 两档映射） |
| **title 颜色** | 名字后第一个空格/左括号之后的部分：`<Text bold={false} color="text">{tail}</Text>` —— **正文最亮色 `#E8E6E0`，不加粗**（`AssistantToolUseMessage.tsx:1008–1014`）；卡头形态就是 `● Edit /path`（`:1020–1033` 的组件注释） | ` ${fg(PALETTE.inactive)(summary)}` = `#8D95A6` 暗灰（`lib/render.js:180`） | **高** | `PALETTE.inactive` → `PALETTE.text` |
| 结果槽缩进 | `GUTTER_FIRST = ' ⎿ '`（空格+⎿+空格，3 列）、`GUTTER_REST = '   '`（3 空格）；gutter 自身 `dimColor`（`AssistantToolUseMessage.tsx:304–305,1360–1375`） | `' ⎿ '` / `'   '` ✓（`lib/render.js:191`），但 gutter 用 `subtle` | 低 | gutter 改用 `theme.dim(...)` |
| 结果正文色 | 按 tone：`add`→`diffAddedWord`、`del`→`diffRemovedWord`、`path`→`ide`、其余 `dimColor`（`AssistantToolUseMessage.tsx:1405–1420`） | 一律 `inactive`（`lib/render.js:192`） | 低 | 普通行改 `theme.dim(...)`；有 diff 内容时加 add/del 两档（`diffAddedWord #57956B` / `diffRemovedWord #B26671`，`theme.ts:361–362`） |
| elapsed chip | 结算后在卡头右侧跟一个 dim 的耗时（`{!isRunning && <Text dimColor>{elapsedText}</Text>}`，`AssistantToolUseMessage.tsx:1354–1358`） | 无 | 低 | 可选：卡头尾加 `theme.dim('1.2s')` |
| 卡背景 | 普通卡可配置 `toolCardBackground #242B3A` / `toolCardBackgroundDim #1C2330`（`theme.ts:363–364`） | 无背景 | 低 | 可选；不画背景反而更接近"极简"模式 |

---

## 2. 建议修改清单（给 lead 按序照改）

### P0 —— 一眼能看出不是上游（4 项，约 60 行改动）

1. **`lib/app.js` `renderPromptBlock()`：去掉内容行的左右竖线。**

   ```js
   // 现在（app.js:692）
   lines.push(`${paint('│')}${head}${body}${theme.fg(PALETTE.subtle)('⛶')}${paint('│')}`)
   // 改成（行宽严格等于 inner = width - 2）
   lines.push(`${head}${body}${' '.repeat(padRight)}${theme.dim('⛶')}`)
   ```

   出处：`EffortInputBorder.tsx:9,100–140`。

2. **`lib/app.js` `renderPromptBlock()`：`❯` 贴左、删 placeholder、光标列改 2。**

   ```js
   // app.js:688  现在
   const head = `${index === 0 ? ` ${theme.fg(PALETTE.accent)(caret)} ` : '   '}`
   // 改成（无前导空格；运行中也不要换成 '…'，上游是把同一个 ❯ 变暗）
   const head = index === 0 ? `${theme.fg(PALETTE.ignition)('❯')} ` : '  '

   // app.js:689-691  删掉整个 placeholder 分支，空输入即空白
   // app.js:697
   return { lines, cursorRow: 1 + position.row, cursorCol: 3 + position.col }
   // → cursorCol: 2 + position.col
   ```

   出处：`PromptInput.tsx:394–398,4770–4774`；SVG `data-cell (2,37)` 与 typing 帧 `(4,37)`。

3. **`lib/bigfont.js` `paintWord()`：纵向渐变改横向。**
   `const t = index / 4` → 在行内按列算 `const t = col / (rowCells.length - 1)`，同色连续段合并输出。
   同时 `lib/render.js:220-221` 的端点改成：
   - `{ from: PALETTE.accent, to: PALETTE.activity }`（dark 下 = 纯 `#7DA1DE`）
   - `{ from: PALETTE.activity, to: '#D7E4FF' }`
   出处：`bigfont.ts:104–112`；`LogoV2.tsx:301–303,556–571`；`shimmer.ts:25`。

4. **`lib/bigfont.js` `wordRows()`：第二行用 2 列字距。**
   `wordRows(word, face)` 增加 `kerning` 参数；`renderHero` 里 `DEEPSEEK` 用 1、`HARNESS` 用 2（classic 是 2/3）。
   出处：`splashFonts.ts:276–342,368`；`splashLayout.ts:44–49`。

### P1 —— 影响气质但不改结构（5 项）

5. **`lib/render.js:180` 工具卡 title 颜色**：`PALETTE.inactive` → `PALETTE.text`。（`AssistantToolUseMessage.tsx:1008–1014`）

6. **`lib/theme.js:137` 工具名兜底色**：`PALETTE.inactive` → `PALETTE.accent`；`:136` 的 `task` 名字色 → `PALETTE.accent`（dot 仍 `toolDotTask`）。（`AssistantToolUseMessage.tsx:316–328`）

7. **`lib/app.js` `renderFooter()`：三个值统一 `inactiveShimmer`、分隔符 `inactive`**；同时在 `lib/theme.js` 的 `PALETTE` 加 `inactiveShimmer: '#AAB2C2'`。（`StatusLine.tsx:521–522,344,615–624`；`theme.ts:347`）

8. **`lib/app.js` `renderHero()` 行序 + 版本行**：
   - 删掉标题后的 `rows.push('')`，在两行大字之间加 `''`
   - `✦ dsh-TUI` + `theme.dim('  v' + version)`（两个空格 + `v`）
   - model 行补 `theme.dim(' · ' + cap(effort) + ' effort')`
   出处：`LogoV2.tsx:687–733`（空行 `:703`）。

9. **`lib/app.js` 全局加 2 列页边距**：live region 与 hero 的每一行前置 2 空格、宽度用 `width - 4`。（`PageMargin.tsx:24–28`，SVG 内容 x 从 2 起）

### P2 —— 观感加分（4 项）

10. **`lib/app.js` `renderContextBar()` 换成背景填色条**：`▰▱` → `\x1b[48;2;…m` 背景块；读数右对齐进自由段，格式 `{used}/{window} {pct}%`（一位小数）；自由段 `#E8E8E8` 底 + `#4A4A4A` 字。（`ContextBarView.tsx:79–118`；`StatusMetrics.ts:138–139,192–199`）

11. **补"已加载上下文"那一行**（输入框上方）：`▶ （Ctrl+P 展开）已加载上下文 · 系统提示词 N 段 · 运行时上下文 N 项 · 工具 N`，只列非空组，`（` 用全角。（`LoadedContextPanel.tsx:69`；`utils/loaded-context.ts:26–35`；SVG frame0 row20）

12. **`lib/theme.js` `detectColorMode()` 补真彩宿主识别**：`WT_SESSION` 或 `TERM_PROGRAM` ∈ {vscode, cursor, windsurf} → `'truecolor'`。（`ink/colorize.ts:23–40`）

13. **工具卡 gutter 与正文改用 `theme.dim()`**（`lib/render.js:191-192`），运行中 dot 去掉 warning 色并加闪烁（`:174–177`）。（`ToolUseLoader.tsx:62,72`；`AssistantToolUseMessage.tsx:304–305,1405–1420`）

---

## 3. 并排对照（同一块 chrome，左上游 / 右我们）

**开屏页头部**（上游左侧留了鲸鱼立绘：页边距 2 + 鲸鱼盒 40 + 间隔 2 = 文字列从屏幕第 44 列起。我们无立绘，所以整块居中）：

```
上游（SVG 静态层，light 主题；DEEPSEEK/HARNESS 用的是 classic 5 列字，因为录制期字体按天轮换）
✦ dsh-TUI  v0.10.2                       ← 两个空格 + "v" + 版本，版本号 dim
█▀▀▀▄ █▀▀▀▀ █▀▀▀▀ █▀▀▀▄ █▀▀▀▀ █▀▀▀▀ █▀▀▀▀ █   █
█   █ █     █     █   █ █     █     █     █ █
█   █ █▀▀▀  █▀▀▀  █▄▄▄▀  ▀▀▀▄ █▀▀▀  █▀▀▀  ██
█   █ █     █     █         █ █     █     █ █
█▄▄▄▀ █▄▄▄▄ █▄▄▄▄ █     █▄▄▄▀ █▄▄▄▄ █▄▄▄▄ █   █
                                                ← 当前源码在这里多一个空行（LogoV2.tsx:703）
█   █  ▄▀▄  █▀▀▀▄ █   █ █▀▀▀▀ █▀▀▀▀ █▀▀▀▀
█   █ █   █ █   █ ██  █ █     █     █
█▀▀▀█ █▀▀▀█ █▄▄▄▀ █ █ █ █▀▀▀   ▀▀▀▄  ▀▀▀▄
█   █ █   █ █ █   █  ██ █         █     █
█   █ █   █ █   █ █   █ █▄▄▄▄ █▄▄▄▀ █▄▄▄▀
deepseek-flash · Max effort              ← model 用 text 色，"· Max effort" dim
欢迎使用 dsh-TUI · 从这里开始            ← 原为 cwd 行（录制时替换成欢迎语），dim
提示：minimal preset 下 /compact 与问卷不可用 · /tips 更多技巧
                                          ↑ 前缀/后缀 dim，中间正文用 text 色

我们（replay 实拍，dark）
✦ dsh-TUI 0.1.0                          ← 单空格、无 v、整行 accent、无扫光
                                         ← 多一个空行（上游这里没有）
██▀▀▄▄ ██▀▀▀▀ ██▀▀▀▀ ██▀▀▄▄ ██▀▀▀▀ ██▀▀▀▀ ██▀▀▀▀ ██  ██
██  ██ ██     ██     ██  ██ ██     ██     ██     ██ ██
██  ██ ██▀▀▀  ██▀▀▀  ██▄▄▀▀  ▀▀▀▀▄ ██▀▀▀  ██▀▀▀  ███
██  ██ ██     ██     ██         ██ ██     ██     ██ ██
██▄▄▀▀ ██▄▄▄▄ ██▄▄▄▄ ██     ██▄▄▄▀ ██▄▄▄▄ ██▄▄▄▄ ██  ██
                                                  ← 上游有空行，我们没有
██  ██  ▄▀▀▄  ██▀▀▄▄ ██  ██ ██▀▀▀▀ ██▀▀▀▀ ██▀▀▀▀
██  ██ ██  ██ ██  ██ ███ ██ ██     ██     ██
██▀▀██ ██▀▀██ ██▄▄▀▀ ██ ███ ██▀▀▀   ▀▀▀▀▄  ▀▀▀▀▄
██  ██ ██  ██ ██ ██  ██  ██ ██         ██     ██
██  ██ ██  ██ ██  ██ ██  ██ ██▄▄▄▄ ██▄▄▄▀ ██▄▄▄▀
deepseek-flash                           ← 缺 " · Max effort"
从这里开始 · 直接输入任务，或 /help 看命令
会话 session-0d1fd82a-1cb0-487f-8a34-b60dfdf6b04d
```

> 注：行数/起始行不同只是因为录制终端 42 行、我们用 30 行，且 SVG 的录制期字体是 classic（5 列）——**字形本身两边都是逐字符相同的**（见 1.2）。这里要比的是行序、字距、颜色分层，不是绝对行号。
> 我们的 DEEPSEEK 行宽 = 55、HARNESS = 48；上游（当前 bold 源码）= 55 / 54。这就是"两行不等宽"的可见后果。

**输入框区**（`╭`/`╮` 之间是 104 个 `─`，此处省略）：

```
上游（SVG rows 36-39，内容区 x=2..107）
╭───────── … ─────────╮          ← 只有上下两条横线
❯                             ⛶   ← ❯ 在内容区第 0 列；⛶ 在最后一列；中间空白（无 placeholder）
╰───────── … ─────────╯
 deepseek-flash · max · 欢迎使用   ← 1 前导空格；值=inactiveShimmer，点=inactive

我们（replay 实拍）
╭───────── … ────────────╮        ← 还多出 2 列（没有页边距）
│ ❯ ask anything · /help for commands                                        ⛶│   ← 多一个前导空格 + placeholder + 右侧竖线
╰───────── … ────────────╯
 deepseek-flash · auto · /home/user
```

**上下文条**：

```
上游 ① 输入框上方一行（frame0 row20，x=3 起）
▶ （Ctrl+P 展开）已加载上下文 · 系统提示词 18 段 · 运行时上下文 2 项 · 工具 27
  ↑ text      ↑ dim 全角括号          ↑ text                        ↑ dim/文本交替

上游 ② 页脚分段条（无符号，纯背景色块）
[#22305F system][#2B3D78 prompt][#344A92 assistant][#4D6BFE thinking][#5A7CFF tools][ #E8E8E8 自由段，右对齐 "13k/64k 19.5%" ]

我们（只有 ② 的替身，且 ① 整行缺失）
 ▱▱▱▱▱▱▱▱ · ctx 0 · tools 309
```


---

## 4. 附：本报告没覆盖 / 不确定的地方

- **未审计**：用户消息行（`❯` + 陶土红 `userPromptLabel #D77757`，`theme.ts:407`）、`✻` 思考行、模态框/选择器、diff 分栏视图、语法高亮 12 色（`theme.ts:372–381`，我们一色未移植）。这些都超出本次六项范围，但语法高亮是整篇最大的"整块缺失"。
- **SVG 帧只含"变化行"**：静态部分在第一个 `<g class="frame ...">` 之前（549 个 `data-cell`），frame0 只补 40 个格（就是上下文条那行）。所以"开屏 + 输入框"的格位来自静态部分，可信；"上下文条"的格位来自 frame0，可信；其余 frame（slash 补全 / help 面板）本次未用。
- **上游页脚的确切 token** 是从 `screens/StatusLine.tsx` 的三处 `color=` 反推的（model/effort/cwd 各自 `<Text color="inactiveShimmer">`），与 SVG 逐格取色 `#626978` 完全吻合，可以采信；但"分隔符 ` · ` 用 `inactive`"这条是从 SVG 的 `#8991a0` 反推的，源码里没找到那一行的拼接处（`StatusLine` 的分隔逻辑在 `:920–935` 一带有 folding 分支，我没逐行读完），如果 lead 要 100% 确定，值得再去 grep 一次 `' · '` 的注入点。
- **`dimColor` 的渲染语义**：上游 `<Text dimColor>` 是 SGR 2 属性；SVG 录制器把 faint 输出成了具体 hex（`#626978`/`#8991a0`）。本报告一律按"`theme.dim(fg(token))`"表达，不学它的 hex 近似。
