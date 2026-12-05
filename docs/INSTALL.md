# 从零安装 dsh-tui

`dsh-tui` 是一个普通 dsh 插件包（`dsh.bundle.patch` 指向 `cordis.patch.yml`）：dsh-base 负责 agent 循环、模型、工具、持久化、沙箱与审批，本包只加一层终端界面。它没有构建步骤、不需要 pnpm、不起 HTTP 服务，装好之后就是一个 profile + 一个启动脚本。

本文在一台已全局安装 dsh `0.2.3-alpha.3` 的机器上，用 `/tmp/install-check` + 临时 profile `tui-check` 完整跑通过（见文末「实测记录」）。

## 0. 前置条件

- **dsh**：全局安装同一版本，并能在 PATH 里找到：

  ```sh
  npm install -g @deepseek-ai/dsh@0.2.3-alpha.3
  dsh --version        # 0.2.3-alpha.3
  ```

  如果 `command -v dsh` 找不到，先把 npm 全局 bin 目录加进 PATH（常见是 `export PATH="$HOME/.npm-global/bin:$PATH"`）。

- **Node.js**：dsh 的 `engines` 是 `^24.22.3 || >=26.13.1`，照着准备最稳：

  ```sh
  node -v
  ```

  实测机器跑在 Node `v24.9.0` 上也能启动（`engines` 只在 npm 安装时告警，运行时不强制），但低于 Node 24 的版本不要用。

- **不需要**：pnpm、`npm install`、编译工具、浏览器、任何端口。

## 1. 放置包，并把 `@deepseek-ai` scope 接到 dsh 安装目录

把 `dsh-tui` 源码放到一个**固定的绝对路径**，例如 `~/dsh-tui`（下面所有路径都以它为例；路径之后不要随手移动）：

```sh
git clone <本仓库地址> ~/dsh-tui      # 或直接 cp -a 一份已有的 dsh-tui 目录
cd ~/dsh-tui
```

包里的代码会 `import '@deepseek-ai/dsh-llm'`、`'@deepseek-ai/dsh-agent'`。这些模块必须和宿主 dsh 进程解析到**同一份实例**（cordis 的服务、事件总线靠模块身份对齐），所以在本包的 `node_modules` 里放一个指向 dsh 安装目录 scope 的软链，而不是再装一份：

```sh
DSH_INSTALL="$(npm root -g)/@deepseek-ai/dsh"
ls "$DSH_INSTALL/node_modules/@deepseek-ai/dsh-llm/package.json"    # 确认 dsh 依赖是嵌套安装的
mkdir -p node_modules
ln -sfn "$DSH_INSTALL/node_modules/@deepseek-ai" node_modules/@deepseek-ai
```

`-n` 不能省：目标 `node_modules/@deepseek-ai` 本身是软链时，少了它会往被指向的目录里面再建一层。

检查一下：

```sh
test -f node_modules/@deepseek-ai/dsh-llm/package.json && echo link-ok
```

> 如果 dsh 不是用 npm 全局装的（比如 pnpm），用启动脚本反推安装目录：
>
> ```sh
> DSH_INSTALL="$(dirname "$(dirname "$(readlink -f "$(command -v dsh)")")")"
> ```

## 2. 建 profile

profile 是 `$DSH_HOME/profiles/<name>` 下的一个包项目（默认 `$DSH_HOME` 就是 `~/.dsh`）。以 `tui` 为名：

```sh
PROFILE_DIR="$HOME/.dsh/profiles/tui"
mkdir -p "$PROFILE_DIR/node_modules"
ln -sfn "$HOME/dsh-tui" "$PROFILE_DIR/node_modules/dsh-tui"

cat > "$PROFILE_DIR/package.json" <<'JSON'
{
  "name": "dsh-profile-tui",
  "private": true,
  "dependencies": {
    "dsh-tui": "link:/path/to/dsh-tui"
  },
  "dsh": {
    "profile": {
      "bundles": [
        "@deepseek-ai/dsh-base",
        "dsh-tui"
      ]
    }
  }
}
JSON
```

要点：

- `bundles` 顺序有意义：`@deepseek-ai/dsh-base` 必须在前——它铺平台 shell、agent 栈和工具；`dsh-tui` 在后面追加终端界面层。
- `dependencies` 里的 `link:` 只是记账（和 `dsh plugin` 命令看到的一致），**真正加载走的是 `node_modules/dsh-tui` 软链**。把上面的 `/path/to/dsh-tui` 换成第 1 步那个绝对路径（本机是 `/home/user/dsh-tui`）。不需要 pnpm install，也不要让 pnpm 去“修复”它。
- 不要手写 `cordis.yml`：首次启动时 dsh 会自动写入一个空入口列表，并且每次启动都会重写它。要加自己的 patch 就写 profile 目录下的 `cordis.patch.yml`（可选）。
- 自定义 profile 名可以随便换（如 `tui-check`），但要把下面启动脚本里的 `--profile tui` 一起改掉。

## 3. 写启动脚本

```sh
mkdir -p "$HOME/.npm-global/bin"
cat > "$HOME/.npm-global/bin/dsh-tui" <<'SH'
#!/bin/sh
# dsh-tui — boot the DeepSeek Harness terminal profile.
set -e
if command -v dsh >/dev/null 2>&1; then
  exec dsh --profile tui "$@"
fi
for candidate in "$HOME/.npm-global/bin/dsh" /usr/local/bin/dsh /usr/bin/dsh; do
  if [ -x "$candidate" ]; then
    exec "$candidate" --profile tui "$@"
  fi
done
echo "dsh-tui: cannot find the dsh launcher; install @deepseek-ai/dsh first" >&2
exit 127
SH
chmod +x "$HOME/.npm-global/bin/dsh-tui"
```

脚本只做一件事：`exec dsh --profile tui "$@"`，把参数原样交给 TUI（`--resume`、`--model`、`--no-color` 等都走 dsh 的 app-args 通道）。`~/.npm-global/bin` 不在 PATH 里的话，启动时用绝对路径，或补一条 `export PATH="$HOME/.npm-global/bin:$PATH"`。

## 4. 验证（不花模型 token）

```sh
dsh --profile tui --help
echo "exit=$?"
```

成功的样子：打印 TUI 自己的帮助（`Usage: dsh --profile tui [options]` 开头），`exit=0`。这一步会完整装配 profile（bundle 解析、插件 import、界面注册），但 `--help` 在启动 agent 之前就返回，**不会请求模型**；也不需要真实 TTY。

再验一下启动脚本：

```sh
dsh-tui --help
echo "exit=$?"
```

两者都返回 0 就装好了。真正对话时直接跑 `dsh-tui`（需要交互终端）：

```sh
cd ~/some/repo && dsh-tui
```

模型凭据与 `dsh web` 共用同一个 `$DSH_HOME`，TUI 不需要单独登录；进界面后可用 `/model` 切模型和推理档位。

## 5. 常见坑

1. **Node 版本**：按 `dsh` 的 `engines`（`^24.22.3 || >=26.13.1`）准备，低于 Node 24 不要用。`npm install` 报 `EBADENGINE` 时先升级 Node，别用 `--force` 硬装。

2. **`@deepseek-ai` 必须是同一份模块实例**：第 1 步的软链是硬要求。漏了或指错（比如 `npm install` 出了第二份 `@deepseek-ai/*`），启动时会看到：

   ```text
   dsh: warning: 1 entry did not activate
   tui-app (dsh-tui): failed to import: Error [ERR_MODULE_NOT_FOUND]: Cannot find package '@deepseek-ai/dsh-llm' imported from .../dsh-tui/lib/app.js
   ```

   因为界面插件没挂上，没有东西处理 `--help`，进程看起来会“卡住”，按 Ctrl+C 退出即可。dsh 升级或换了安装目录后，重做第 1 步，让软链指向**当前**运行的那份 dsh。

3. **profile 的 `node_modules` 少链 `dsh-tui`**：stderr 会出现

   ```text
   dsh: skipping profile bundle "dsh-tui": Error: dsh: cannot resolve profile bundle "dsh-tui" from the dsh installation or .../profiles/tui
   ```

   同样会挂住不返回。检查 `ls -l ~/.dsh/profiles/tui/node_modules/dsh-tui` 是否指向包目录。

4. **`NO_COLOR` 会关掉全部配色**：只要环境里设置了 `NO_COLOR`（值是什么都算，空字符串也算）就没有颜色；`--no-color` 等价。想强制档位用 `DSH_TUI_COLOR=truecolor` 或 `DSH_TUI_COLOR=256`；真彩色还需要终端报 `COLORTERM=truecolor`。

5. **路径写死**：包路径会出现在 profile 的 `package.json` 和两个软链里。移动 `~/dsh-tui`（或改 profile 名）后要重做第 1、2 步，否则就是坑 2、3 的报错。

6. **非交互环境**：`stdin` 不是 TTY 时 TUI 会明确报 `dsh-tui: this surface needs an interactive terminal` 并以 1 退出；SSH/CI 里只能验证 `--help`。

7. **别在 profile 里再跑包管理**：不要 `pnpm install`、不要 `npm link`。它们可能把 `link:`/软链换成实体副本，破坏模块实例唯一性；真要加插件，用 `dsh plugin --profile tui add <package>` 并确认 `node_modules/dsh-tui` 仍是软链。

## 6. 卸载

```sh
rm -rf "$HOME/.dsh/profiles/tui"
rm -f  "$HOME/.npm-global/bin/dsh-tui"
rm -rf "$HOME/dsh-tui"        # 如果不再需要包本体
```

没有其它全局状态：会话与配置都在 `$DSH_HOME` 下，与 profile 无关。

## 实测记录

2026-12-05，在 `/tmp/install-check` 按本文步骤走了一遍（复用本机已装的 dsh `0.2.3-alpha.3`，新建 profile `tui-check`，Node `v24.9.0`）：

```text
$ dsh --profile tui-check --help
Usage: dsh --profile tui [options]

An interactive terminal for DeepSeek Harness: streaming answers, tool cards,
approvals, and the full agent toolset — in one process, no browser.
...
$ echo $?
0
```

`dsh-tui --help`（同一 profile 的启动脚本）同样退出 0。测试完临时 profile 已删除。

> 帮助文本里的 `--profile tui` 是写死的文案；profile 改名后帮助仍显示 `tui`，不影响运行。
