# seagull-bot-token

不依赖运行时环境的 Go 单二进制：从当前工作目录向上定位 `.seagull/project.json`，用项目 `botAuthKey` 生成项目 bot 的鉴权 token 标记，写到 stdout 一行。

仅使用 Go 标准库，可静态分发。源码与预编译 bin（`bin/`，覆盖 `linux`/`darwin`/`windows` × `amd64`/`arm64`）随 Rock 仓提交；由 Rock workspace 建立（onboarding）时按本地 OS/arch 复制到执行器可见缓存路径（Linux/macOS `~/.cache/seagull/bin/seagull-bot-token`，Windows `%LOCALAPPDATA%\seagull\bin\seagull-bot-token.exe`）。缓存被清后可由同一 bin 重新复制，无需联网下载。

## 用法

```bash
cd <项目工作目录>            # 任意子目录也可以，会向上查找
seagull-bot-token --bot B0005 --session-id <agentSessionId>
seagull-bot-token --bot B0005 --agent-name dsh --session-id <agentSessionId>   # agent-name 可选
```

成功时 stdout 只输出一行：

```text
[SEAGULL-BOT-AUTH v1 project=<projectId> bot=<no> agentName=<agentName> agentSessionId=<sessionId> ts=0 sig=<hex>]
```

- `sig = hex(HMAC-SHA256(botAuthKey, "<projectId>|<botNo>|<agentName>|<sessionId>|0"))`（小写 hex）；`agentName` 不传时为空。
- `--agent-name` 用于把当前执行器名（由 `agent-session-recording` 取 `AGENT_NAME`，如 `dsh`/`codex`/`opencode`）绑定进 token，不传时 `agentName=` 为空。
- `--session-id` **必填**，用于把当前 Agent 会话 id（由 `agent-session-recording` 取）绑定进 token，供 relay 写入会话信息表并回填 `x-session-id` 头；不传或为空直接非 0 退出。
- `ts=0` 固定不写时间，因此同一会话（同 project/bot/agent-name/session-id）重复生成得到同一个 marker；校验端把 `ts=0` 视为无时间戳/不过期（旧版带真实时间戳的 marker 仍按原 TTL 校验）。
- 找不到 `.seagull/project.json`、文件无效、缺少 `projectId`/`botAuthKey`、未启用或参数错误时以非 0 退出，错误写到 stderr。
- 任何输出（stdout/stderr）都不会打印 `botAuthKey`。

`--version` 打印版本号；`--help` 打印用法。

## 构建

```bash
cd packages/rock/exec_tools/seagull-bot-token
go test ./...
CGO_ENABLED=0 go build -trimpath -ldflags "-s -w -X main.version=1.1.0" -o seagull-bot-token .
```

跨平台交叉编译（产物写入 `bin/`）：

```bash
for spec in "linux amd64" "linux arm64" "darwin amd64" "darwin arm64" "windows amd64" "windows arm64"; do
  set -- $spec
  ext=""
  [ "$1" = "windows" ] && ext=".exe"
  CGO_ENABLED=0 GOOS="$1" GOARCH="$2" go build -trimpath -ldflags "-s -w -X main.version=1.1.0" \
    -o "bin/seagull-bot-token-$1-$2$ext" .
done
```

## 预编译 bin 命名

资产命名 `seagull-bot-token-<os>-<arch>`（Windows 为 `.exe`），覆盖 `linux`/`darwin`/`windows` × `amd64`/`arm64`。Rock 按 `process.platform`（linux/darwin/win32）与 `process.arch`（x64/arm64）映射到对应资产后复制到缓存路径。

## 安全说明

- `.seagull/project.json` 是密钥文件：由 Rock 启用项目时以 `0600` 写入，且 `.seagull/` 应加入项目 `.gitignore`。
- token 是项目凭证门禁而非文件系统沙箱；能读取项目目录 key 的进程即可生成合法 token。
- 轮换（或停用）项目 `botAuthKey` 后，旧 token 随校验端策略失效。
