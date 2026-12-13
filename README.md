# pi-xmu-tokens

English | [简体中文](#简体中文)

---

## English

A project-level extension for the [pi coding agent](https://www.npmjs.com/package/@mariozechner/pi-coding-agent) that wires up Xiamen University's Nanqiang ZhiShu token platform (`https://token.xmu.edu.cn/v1`). Core design: **the code only contains mechanisms; every conclusion comes from behavior probing** — no hard-coded model names, no vendor guessing. Whether a feature is supported is decided by what real requests actually return.

### Features

- **Fully automatic, nothing hard-coded**
  - Model list: fetched live from `GET /v1/models` (non-chat models such as embeddings/rerankers are filtered automatically)
  - Thinking toggle and wire format: real requests are sent through candidate formats in order, stopping at the first hit — `deepseek` (`thinking:{type}`) → `qwen` (`enable_thinking`) → `qwen-chat-template` → `openai` (`reasoning_effort`)
  - Can thinking be turned off? After a hit, one "off" request verifies it; models that cannot be turned off get the off level hidden automatically
  - Effort levels (optional, `probeLevels: true`): each of `minimal/low/medium/high/xhigh` is tried; levels rejected by the gateway with 4xx are hidden automatically, and `xhigh` is enabled explicitly only when accepted
- **Fast startup**: three-tier cache — fresh (default 168h) → registers with zero network requests in milliseconds; stale → registers with the old cache immediately and re-probes silently in the background; first run → one list fetch + parallel probing
- **Zero switching between campus and off-campus**: at startup the local tunnel port is probed (millisecond-level). If a listener is found → traffic automatically goes through a local forwarder and the SSH tunnel; otherwise → direct connection. One config for both; off-campus just adds one ssh command
- **Full TLS verification**: the forwarder performs SNI and certificate checks against the real hostname; the jump host only sees ciphertext and never the API Key
- **Docker friendly**: when pi runs inside a container and the tunnel lives on the host, one line `forward.host` pointing at the host bridge IP does the job
- **Fail-safe**: no crash when offline (a fresh cache still registers), skipped when no key is present, failed probes are never cached
- **Human findings always win**: measured conclusions go into `overrides` in `.pi/xmu-models.json` and override automatic probing

### Getting started

**1. Install the extension** (this repository is itself a ready-to-use pi project; you can also copy just the two files)

```bash
mkdir -p your-project/.pi/extensions
cp .pi/extensions/xmu-models.ts your-project/.pi/extensions/
cp .pi/xmu-models.json       your-project/.pi/          # optional: it also works without this file
```

If a global copy exists, remove `~/.pi/agent/extensions/xmu-models.ts` to avoid double registration.

**2. Provide the key** (either way)

```bash
export XMU_API_KEY=your-key          # put it in ~/.bashrc once
# or write it to <project>/.pi/xmu.key (remember to gitignore it)
```

**3. Start pi**. The first run fetches the model list and probes (one-time cost); results are cached in `.pi/xmu-models.cache.json` (auto-generated, gitignored).

### Off-campus access (SSH tunnel)

You need a Linux jump host inside the campus network that can reach the platform, and your machine must be able to ssh into it. Off campus, start the tunnel first, then pi:

```bash
ssh -N -o ServerAliveInterval=30 -o ServerAliveCountMax=3 \
    -o ExitOnForwardFailure=yes \
    -L 8444:token.xmu.edu.cn:443 user@jump-host
```

Keep it in tmux/screen, or use `autossh -M 0 -N -L 8444:token.xmu.edu.cn:443 user@jump-host` for auto-reconnect.

**Verify the tunnel** (off-campus machines cannot resolve the campus domain — that is normal; pi does not rely on local DNS; use `--resolve` to verify):

```bash
curl --resolve token.xmu.edu.cn:8444:127.0.0.1 \
     https://token.xmu.edu.cn:8444/v1/models \
     -H "Authorization: Bearer your-key"
```

A model JSON response means the tunnel works. At startup the log states clearly which path was taken:

```
[xmu] Tunnel detected at 127.0.0.1:8444 (Chinese log): forwarding via SSH tunnel → https://token.xmu.edu.cn/v1
```

Security note: `-L 0.0.0.0:8444` lets other machines on your LAN borrow your tunnel; if it exists only for containers, bind the bridge IP instead, e.g. `-L 172.17.0.1:8444:token.xmu.edu.cn:443`.

### Docker scenario

When pi runs inside a container and the tunnel runs on the host, the container's `127.0.0.1` cannot reach the host's port. Bind the tunnel on the host to `0.0.0.0` (or the docker0 IP), then tell the extension where the tunnel is:

```bash
# inside the container, find the host bridge IP (usually 172.17.0.1)
ip route | grep default
```

```bash
export XMU_TUNNEL_HOST=172.17.0.1    # or in .pi/xmu-models.json: "forward": { "host": "172.17.0.1" }
```

### Configuration reference

`.pi/xmu-models.json` (**all fields optional** — without this file everything runs on automatic defaults):

| Field         | Default                       | Description                                                                                                                                                            |
| ------------- | ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `baseUrl`     | `https://token.xmu.edu.cn/v1` | Platform entry point                                                                                                                                                   |
| `ttlHours`    | `168`                         | Probe cache TTL in hours                                                                                                                                               |
| `probe`       | `true`                        | `false` = never probe; unknown models register as non-thinking (for determinism)                                                                                       |
| `probeLevels` | `false`                       | `true` = probe effort levels one by one (costs some tokens, off by default)                                                                                            |
| `forward`     | `null`                        | Tunnel overrides: `host` / `tunnelPort` / `upstream` / `listen` / `ca`. Unset = fully automatic                                                                        |
| `overrides`   | `{}`                          | Human-measured conclusions (always beat probing): `reasoning`, `thinkingFormat`, `thinkingLevelMap`, `contextWindow`, `maxTokens`, `cost` (per million tokens), `note` |
| `prices`      | `{}`                          | Standalone prices when you do not want to touch `overrides`                                                                                                            |

Environment variables:

| Variable          | Description                                                                           |
| ----------------- | ------------------------------------------------------------------------------------- |
| `XMU_API_KEY`     | API key (or write it to `.pi/xmu.key`)                                                |
| `XMU_TUNNEL_HOST` | Host running the tunnel (default `127.0.0.1`; in Docker set it to the host bridge IP) |
| `XMU_TUNNEL_PORT` | Local tunnel port (default `8444`)                                                    |
| `XMU_BASE_URL`    | Platform entry point override                                                         |

Command: `/xmu-reprobe` — clears the probe cache and re-probes in the background; takes effect after restarting pi (useful when the platform's model list changes).

### How it works

1. **Startup**: probe the local tunnel port (millisecond TCP connect) → decide direct connection or start the local forwarder (`pi → http://127.0.0.1:<random>/v1 → TLS (SNI = real hostname) → ssh tunnel → gateway`, closed with the session) → register the provider in one of the three cache modes
2. **Probing**: for every non-overridden model, send real requests in the order `deepseek → qwen → qwen-chat-template → openai`, checking the response for `reasoning_content` / `reasoning` / `reasoning_text` or an inline `<think>` block; on a hit, verify the off switch; optionally probe effort levels one by one
3. **Registration**: write pi compat fields according to the hit format (`thinkingFormat`, `requiresReasoningContentOnAssistantMessages`, `supportsReasoningEffort`, `maxTokensField`, `supportsDeveloperRole`); level mapping and off hiding go into the model-level `thinkingLevelMap`

Known limits: for `qwen`/`zai` wire formats pi upstream only has a boolean toggle — the protocol has no effort parameter, so the six-level UI degrades to on/off as it should; the platform's `/v1/models` returns no price metadata, so prices cannot be probed and belong in `overrides` when needed.

### Tests

```bash
node scripts/test-xmu-extension.mjs
```

54 assertions covering: first probe / cache hit / format hits and rejected-level hiding / non-switchable off / effort-level probing (openai and deepseek) / tunnel auto-detection (direct, forwarder, non-loopback host, bad-certificate fail-safe) / offline degradation / missing key / no config file at all.

### License

Released under the [GNU General Public License v3.0](./LICENSE).

---

## 简体中文

[English](#english) | 简体中文

厦门大学「南强智枢·词元服务平台」的 [pi coding agent](https://www.npmjs.com/package/@mariozechner/pi-coding-agent) 项目级扩展。核心设计：**代码只含机制，一切结论靠行为探测**——不写死模型名、不猜厂商，支持与不支持都由真实请求的响应说了算。

### 特性

- **全自动，零写死**
  - 模型列表：`GET /v1/models` 动态拉取（自动过滤 embedding/rerank 等非对话模型）
  - 思考开关与线格式：按候选格式依次发真实请求，命中即停——`deepseek`（`thinking:{type}`）→ `qwen`（`enable_thinking`）→ `qwen-chat-template` → `openai`（`reasoning_effort`）
  - 思考能否关闭：命中后再发一次「关」的请求验证，关不掉的模型自动隐藏 off 档
  - 强度档位（可选，`probeLevels: true`）：逐档试 `minimal/low/medium/high/xhigh`，被网关 4xx 拒收的档位自动隐藏，`xhigh` 通过才显式启用
- **启动快**：三层缓存——新鲜（默认 168h）→ 0 网络请求毫秒级注册；过期 → 先用旧缓存注册、后台静默重探测；首次 → 一次列表拉取 + 并行探测
- **校内外零切换**：启动时探测本地隧道端口（毫秒级），有监听 → 自动经本地转发器走 SSH 隧道；无监听 → 直连。同一份配置，校外只多一条 ssh 命令
- **TLS 完整校验**：转发器按真域名做 SNI 与证书校验，跳板机只见密文，看不到 API Key
- **Docker 友好**：pi 跑在容器里、隧道挂在宿主机时，一行 `forward.host` 指向宿主机网桥 IP 即可
- **fail-safe**：断网不崩（有新鲜缓存照常注册）、无密钥跳过、探测失败不落缓存下次重试
- **人工结论永远优先**：实测结论写进 `.pi/xmu-models.json` 的 `overrides`，覆盖自动探测

### 从零开始

**1. 放扩展**（本仓库本身就是开箱即用的 pi 项目，也可以只复制这两个文件）

```bash
mkdir -p 你的项目/.pi/extensions
cp .pi/extensions/xmu-models.ts 你的项目/.pi/extensions/
cp .pi/xmu-models.json       你的项目/.pi/          # 可选：不写这个文件也完全能跑
```

如果之前装过全局版，删除 `~/.pi/agent/extensions/xmu-models.ts` 避免双重注册。

**2. 给密钥**（二选一）

```bash
export XMU_API_KEY=你的key          # 写进 ~/.bashrc 一次性
# 或写入 <项目>/.pi/xmu.key 文件（记得 gitignore）
```

**3. 启动 pi**。首次会拉模型列表并探测（一次性成本），结果落 `.pi/xmu-models.cache.json`（自动生成，gitignore）。

### 校外使用（SSH 隧道）

需要一台校园网内可访问平台的 Linux 跳板机，且本机能 ssh 登录它。校外先挂隧道再启动 pi：

```bash
ssh -N -o ServerAliveInterval=30 -o ServerAliveCountMax=3 \
    -o ExitOnForwardFailure=yes \
    -L 8444:token.xmu.edu.cn:443 user@跳板机
```

建议放 tmux/screen 里，或用 `autossh -M 0 -N -L 8444:token.xmu.edu.cn:443 user@跳板机` 自动重连。

**验证隧道**（校外解析不了校内域名是正常的，pi 不依赖本地 DNS；验证用 `--resolve` 绕过）：

```bash
curl --resolve token.xmu.edu.cn:8444:127.0.0.1 \
     https://token.xmu.edu.cn:8444/v1/models \
     -H "Authorization: Bearer 你的key"
```

返回模型 JSON 即通。启动 pi 时日志会明确说明走了哪条路：

```
[xmu] 检测到隧道 127.0.0.1:8444，经转发器走 SSH 隧道：http://127.0.0.1:xxxxx → https://token.xmu.edu.cn/v1
[xmu] 首次初始化完成：2 个模型，探测结果已写入 xmu-models.cache.json
```

安全提示：`-L 0.0.0.0:8444` 会让局域网内其他机器也能借用你的隧道；只为容器用的话建议绑网桥 IP，如 `-L 172.17.0.1:8444:token.xmu.edu.cn:443`。

### Docker 容器场景

pi 在容器内、隧道在宿主机时，容器内 `127.0.0.1` 连不到宿主机端口。宿主机隧道绑 `0.0.0.0`（或 docker0 IP）后，告诉扩展隧道在哪：

```bash
# 容器内查宿主机网桥 IP（一般是 172.17.0.1）
ip route | grep default
```

```bash
export XMU_TUNNEL_HOST=172.17.0.1    # 或在 .pi/xmu-models.json 写 "forward": { "host": "172.17.0.1" }
```

### 配置参考

`.pi/xmu-models.json`（**全部字段可选**——没有这个文件时一切走默认自动）：

| 字段          | 默认                          | 说明                                                                                                                                              |
| ------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `baseUrl`     | `https://token.xmu.edu.cn/v1` | 平台入口                                                                                                                                          |
| `ttlHours`    | `168`                         | 探测缓存有效期（小时）                                                                                                                            |
| `probe`       | `true`                        | `false` = 完全不探测，未知模型一律按无思考注册（要确定性时用）                                                                                    |
| `probeLevels` | `false`                       | `true` = 逐档探测强度档位（多花一些 token，默认关）                                                                                               |
| `forward`     | `null`                        | 隧道参数覆盖：`host` / `tunnelPort` / `upstream` / `listen` / `ca`。不配置 = 全默认自动感知                                                       |
| `overrides`   | `{}`                          | 人工实测结论（永远优先于探测）：`reasoning`、`thinkingFormat`、`thinkingLevelMap`、`contextWindow`、`maxTokens`、`cost`（元/百万 tokens）、`note` |
| `prices`      | `{}`                          | 不想动 overrides 时，单独填价格                                                                                                                   |

环境变量：

| 变量              | 说明                                                             |
| ----------------- | ---------------------------------------------------------------- |
| `XMU_API_KEY`     | API Key（也可写 `.pi/xmu.key` 文件）                             |
| `XMU_TUNNEL_HOST` | 隧道所在主机（默认 `127.0.0.1`；Docker 容器场景填宿主机网桥 IP） |
| `XMU_TUNNEL_PORT` | 隧道本地端口（默认 `8444`）                                      |
| `XMU_BASE_URL`    | 平台入口覆盖                                                     |

命令：`/xmu-reprobe` —— 清除探测缓存并后台重新探测，重启 pi 生效（平台模型列表变化后用）。

### 工作原理

1. **启动**：探测本地隧道端口（毫秒级 TCP connect）→ 决定直连或起本地转发器（`pi → http://127.0.0.1:<随机>/v1 → TLS（SNI=真域名）→ ssh 隧道 → 网关`，随 session 关闭）→ 按缓存状态走三层模式之一注册 provider
2. **探测**：对每个未 override 的模型按 `deepseek → qwen → qwen-chat-template → openai` 顺序发真实请求，看响应里的 `reasoning_content` / `reasoning` / `reasoning_text` 或正文 `<think>`；命中后追加 off 验证；（可选）逐档强度探测
3. **注册**：按命中格式写入 pi 的 compat 字段（`thinkingFormat`、`requiresReasoningContentOnAssistantMessages`、`supportsReasoningEffort`、`maxTokensField`、`supportsDeveloperRole`），强度映射与 off 隐藏写入 model 顶层 `thinkingLevelMap`

已知边界：`qwen`/`zai` 系线格式在 pi 上游只有布尔开关，协议上无强度参数，六档 UI 如实退化为开/关；平台 `/v1/models` 不返回价格元数据，价格探测不到，需要时在 `overrides` 里填。

### 测试

```bash
node scripts/test-xmu-extension.mjs
```

54 项断言，覆盖：首次探测 / 缓存命中 / 格式命中与拒收隐藏 / off 不可关 / 强度档位探测（openai 与 deepseek）/ 隧道自动感知（直连、转发、非回环主机、坏证书 fail-safe）/ 断网降级 / 无密钥跳过 / 无配置文件全默认。

### 许可

基于 [GNU 通用公共许可证 v3.0（GPL-3.0）](./LICENSE) 开源。
