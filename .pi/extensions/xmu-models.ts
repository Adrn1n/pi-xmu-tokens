// SPDX-License-Identifier: GPL-3.0
//
// Copyright (C) 2026 pi-xmu-tokens contributors
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU General Public License as published by
// the Free Software Foundation, version 3 of the License.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU General Public License for more details.
//
// You should have received a copy of the GNU General Public License
// along with this program.  If not, see <https://www.gnu.org/licenses/>.

/**
 * 厦门大学 南强智枢·词元服务平台 — 项目级模型扩展
 *
 * 放置：<项目>/.pi/extensions/xmu-models.ts（pi 自动发现项目级扩展，随仓库走）
 * 全局版 ~/.pi/agent/extensions/xmu-models.ts 应删除，避免双重注册。
 *
 * 配套文件（均在 <项目>/.pi/ 下）：
 *   xmu-models.json        人工配置：baseUrl（校外 SSH 隧道）、overrides（实测结论）、价格、TTL。可提交 git。
 *   xmu-models.cache.json  自动探测缓存。由本扩展生成/覆写，建议加入 .gitignore。
 *   xmu.key                API Key 备选方案。也可用环境变量 XMU_API_KEY。加入 .gitignore。
 *
 * 启动成本（扩展每次 pi 启动都会执行，但不是每次都访问网络）：
 *   1. 缓存新鲜（< ttlHours）  → 0 次网络请求，毫秒级完成注册；
 *   2. 缓存过期但存在         → 立即用旧缓存注册（不阻塞启动），后台静默重探测，下次启动生效；
 *   3. 无缓存（首次）         → 1 次 GET /v1/models + 仅为「没有 override 的模型」发探测请求，结果落缓存。
 *
 * 设计原则：
 *   - 代码只含机制（探测 / 缓存 / 注册），不含任何模型名特例；
 *   - 人工实测结论一律写进 xmu-models.json 的 overrides，overrides 永远优先于探测；
 *   - 探测的是「行为」而不是「名字」：按候选格式依次发真实请求，看响应里有没有思考字段；
 *   - 所有猜测都是 fail-safe：探测失败按无思考处理，绝不阻塞或搞挂 pi。
 *
 * 关于思考强度档位：探测覆盖「pi 真会发档位参数」的格式——openai（reasoning_effort）与
 * deepseek（thinking:{type} + reasoning_effort 同发）；qwen/zai 系线格式只有布尔开关，
 * 协议上无强度参数可发，六档 UI 如实退化为开/关。注意「档位被网关接受」与「档位真实
 * 改变思考量」是两回事：前者自动探测，后者单次样本噪声大，建议 curl 对比后写入 overrides。
 *
 * 校外访问（校内/校外同一份配置，零切换）：先跑一条 ssh 隧道命令
 *   ssh -N -L 8444:token.xmu.edu.cn:443 user@校内跳板
 * 扩展启动时探测隧道端口（默认 127.0.0.1:8444，可用 XMU_TUNNEL_HOST/XMU_TUNNEL_PORT 或 forward.host/forward.tunnelPort 改）：
 *   有监听 → 自动起本地转发器：pi → http://127.0.0.1:<随机>/v1 → TLS（SNI=真域名，证书校验完整）
 *           → ssh 隧道 → 网关。跳板机只看到密文，看不到 API Key；转发器随 session_shutdown 关闭。
 *   无监听 → 直连（校内常态，毫秒级本地探测，零开销）。
 * 即：校内什么都不做；校外多跑一条 ssh 命令即可；隧道校内挂着也能用（流量绕跳板一圈）。
 * Docker 容器：pi 在容器内而隧道在宿主机时，容器内 127.0.0.1 连不到宿主机端口——
 *   宿主机侧 ssh -L 绑 0.0.0.0（或 docker0 IP），容器内用 XMU_TUNNEL_HOST=宿主机网桥 IP（一般 172.17.0.1）。
 */
import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { fileURLToPath } from "node:url";
import path from "node:path";

const DEFAULT_BASE_URL = "https://token.xmu.edu.cn/v1"; // 平台入口，一般不动
const DEFAULT_TUNNEL_PORT = 8444;  // SSH 隧道本地端口（校外自动感知用），可用 XMU_TUNNEL_PORT / forward.tunnelPort 覆盖
const DEFAULT_TTL_HOURS = 24 * 7; // 缓存有效期，可在 xmu-models.json 用 ttlHours 覆盖
const PROBE_TIMEOUT_MS = 12_000;  // 单个探测请求超时
const PROBE_MAX_TOKENS = 512;     // 探测请求的输出上限，控制费用（触发思考也够输出一段）
const SKIP_RE = /embed|rerank|whisper|tts|asr|audio|speech/i; // 非对话模型：不注册、不探测

/** 能力描述：overrides 与探测结果共用同一结构 */
interface Capability {
    reasoning: boolean;       // pi 的总开关：false 则 UI 只有 off 档、不发任何思考参数
    thinkingFormat?: string;  // 命中的线格式 → compat.thinkingFormat
    offUnsupported?: boolean; // 思考关不掉 → model.thinkingLevelMap.off = null（隐藏 off 档）
    thinkingLevelMap?: Record<string, string | null>; // 强度档位映射/隐藏（探测或人工给出）
    contextWindow?: number;
    maxTokens?: number;
}

interface OverrideEntry extends Capability {
    cost?: { input: number; output: number };
    note?: string;
}

interface ManualConfig {
    baseUrl?: string;      // 平台入口（默认官方地址，一般不动）
    forward?: ForwardConfig | null; // 可选：仅用于覆盖隧道默认参数（tunnelPort/upstream/listen/ca）；
    // 不配置 = 全默认自动感知，无需为校内/校外维护两份配置
    ttlHours?: number;
    probe?: boolean;       // false = 完全不探测，未知模型一律 reasoning:false（要确定性时用）
    probeLevels?: boolean; // true = 对 openai 格式命中的模型逐档探测强度档位（默认关，见 probeLevelsFor）
    overrides?: Record<string, OverrideEntry>;
    prices?: Record<string, { input: number; output: number }>;
}

interface CacheFile {
    version: 1;
    updatedAt: string; // ISO 时间
    ids: string[];     // 平台对话模型列表（已过滤非对话模型）
    probes: Record<string, Capability>; // 仅存探测结果；overrides 不落缓存，每次启动实时合并
}

/** 探测用的思考开关候选格式，按国内平台出现频率排序，命中即停 */
interface FormatProbe {
    format: string;
    on: Record<string, unknown>;
    off: Record<string, unknown> | null; // null = 该格式「关」就是不发参数，无法也无需检测
}

const THINKING_FORMATS: FormatProbe[] = [
    // deepseek：pi 源码 openai-completions.js —— thinking:{type} 开关（实测词元平台有效）
    { format: "deepseek", on: { thinking: { type: "enabled" } }, off: { thinking: { type: "disabled" } } },
    // qwen：顶层 enable_thinking。与 "zai" 线格式完全等价（pi 源码同一分支），故探测不区分
    { format: "qwen", on: { enable_thinking: true }, off: { enable_thinking: false } },
    // qwen-chat-template：vLLM 托管 Qwen/GLM 系常用
    {
        format: "qwen-chat-template",
        on: { chat_template_kwargs: { enable_thinking: true } },
        off: { chat_template_kwargs: { enable_thinking: false } },
    },
    // openai：reasoning_effort（off = 不发参数）
    { format: "openai", on: { reasoning_effort: "low" }, off: null },
];

// ---------------------------------------------------------------- 工具函数

function findProjectRoot(): string {
    // 首选：扩展自身位于 <root>/.pi/extensions/xmu-models.ts，反推项目根（不依赖 pi 的启动目录）
    try {
        const here = fileURLToPath(import.meta.url);
        const extDir = path.dirname(here);
        if (path.basename(extDir) === "extensions" && path.basename(path.dirname(extDir)) === ".pi") {
            return path.resolve(path.dirname(extDir), "..");
        }
    } catch {
        /* import.meta.url 不可用时走兜底 */
    }
    // 兜底：从启动 cwd 向上找 .pi 或 .git
    let dir = process.cwd();
    for (let i = 0; i < 12; i++) {
        if (existsSync(path.join(dir, ".pi")) || existsSync(path.join(dir, ".git"))) return dir;
        const parent = path.dirname(dir);
        if (parent === dir) break;
        dir = parent;
    }
    return process.cwd();
}

function readJson<T>(file: string): T | undefined {
    try {
        return JSON.parse(readFileSync(file, "utf8")) as T;
    } catch {
        return undefined;
    }
}

function resolveApiKey(piDir: string): string | undefined {
    const env = process.env.XMU_API_KEY?.trim();
    if (env) return env;
    const keyFile = path.join(piDir, "xmu.key");
    if (existsSync(keyFile)) {
        const v = readFileSync(keyFile, "utf8").trim();
        if (v) return v;
    }
    return undefined;
}

function ageHours(iso: string): number {
    const t = Date.parse(iso);
    return Number.isNaN(t) ? Infinity : (Date.now() - t) / 3_600_000;
}

function fmtAge(iso: string): string {
    const h = ageHours(iso);
    if (!Number.isFinite(h)) return "未知时间";
    if (h < 1) return `${Math.max(1, Math.round(h * 60))} 分钟`;
    if (h < 48) return `${Math.round(h)} 小时`;
    return `${Math.round(h / 24)} 天`;
}

function writeCache(file: string, ids: string[], probes: Record<string, Capability>): void {
    const payload: CacheFile = { version: 1, updatedAt: new Date().toISOString(), ids, probes };
    try {
        writeFileSync(file, JSON.stringify(payload, null, 2));
    } catch {
        /* 只读仓库等场景忽略，本次会话内仍可用 */
    }
}

// ---------------------------------------------------------------- 网络探测

interface ChatProbeResult {
    ok: boolean;
    status?: number;      // 拒收时的 HTTP 状态码（4xx = 网关明确不认该参数/档位）
    reasoning: string;    // reasoning_content / reasoning / reasoning_text 三字段任意命中
    inlineThink: boolean; // 正文里出现 <think>...</think>（部分 vLLM 系模板的行为）
}

async function chatOnce(
    baseUrl: string,
    headers: Record<string, string>,
    model: string,
    extra: Record<string, unknown>,
): Promise<ChatProbeResult> {
    const res = await fetch(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify({
            model,
            messages: [{ role: "user", content: "1+1 等于几？直接回答数字。" }],
            max_tokens: PROBE_MAX_TOKENS,
            temperature: 0,
            stream: false,
            ...extra,
        }),
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (!res.ok) return { ok: false, status: res.status, reasoning: "", inlineThink: false };
    const data = (await res.json()) as {
        choices?: Array<{ message?: Record<string, unknown> }>;
    };
    const msg = data?.choices?.[0]?.message ?? {};
    const reasoning =
        [msg.reasoning_content, msg.reasoning, msg.reasoning_text].find(
            (v) => typeof v === "string" && v.trim(),
        ) ?? "";
    const content = typeof msg.content === "string" ? msg.content : "";
    return { ok: true, reasoning, inlineThink: /<think>[\s\S]*<\/think>/.test(content) };
}

function hasThinking(r: ChatProbeResult): boolean {
    return r.reasoning.trim().length > 0 || r.inlineThink;
}

/** pi 六档中随 reasoning_effort 真实多档的强度值（xhigh 需显式映射才会出现在 UI，见 getSupportedThinkingLevels） */
const EFFORT_LEVELS = ["minimal", "low", "medium", "high", "xhigh"] as const;

/**
 * 强度档位探测：逐档发真实请求，网关拒收（4xx）→ null 隐藏该档；
 * xhigh 被接受 → 显式映射 "xhigh" 启用。网络异常/5xx 保守视为有效（不隐藏）。
 * 仅对「pi 真的会发档位参数」的格式有意义（pi 源码 openai-completions.js）：
 *   openai   → reasoning_effort: <档位名>
 *   deepseek → thinking:{type:enabled} 与 reasoning_effort:<档位名> 同发
 *   qwen/zai 系（enable_thinking 布尔）协议上没有强度参数，pi 只发 true/false，不探测。
 */
async function probeLevelsFor(
    baseUrl: string,
    headers: Record<string, string>,
    id: string,
    onBody: Record<string, unknown>, // 随档位一起发的「思考开」参数（openai 格式为空对象）
): Promise<Record<string, string | null>> {
    const map: Record<string, string | null> = {};
    for (const level of EFFORT_LEVELS) {
        try {
            const r = await chatOnce(baseUrl, headers, id, { ...onBody, reasoning_effort: level });
            if (r.ok) {
                if (level === "xhigh") map.xhigh = "xhigh";
            } else if (typeof r.status === "number" && r.status >= 400 && r.status < 500) {
                map[level] = null;
            }
        } catch {
            /* 超时/网络异常：保守视为有效 */
        }
    }
    return map;
}

/**
 * 探测单个模型：按候选格式依次发真实请求，命中即停。
 * 返回 failed:true 表示全程网络异常（结果不落缓存，下次启动重试）；
 * 正常响应但无思考字段 = 平台/后端静默忽略开关（如校内 vLLM），按 reasoning:false 缓存。
 */
async function probeModel(
    baseUrl: string,
    headers: Record<string, string>,
    id: string,
    levelsEnabled: boolean,
): Promise<Capability & { failed?: boolean }> {
    let gotResponse = false;
    for (const f of THINKING_FORMATS) {
        let r: ChatProbeResult;
        try {
            r = await chatOnce(baseUrl, headers, id, f.on);
        } catch {
            continue; // 超时/网络异常：试下一格式
        }
        gotResponse = true;
        if (!r.ok) continue;      // 网关 4xx 拒收该参数：试下一格式
        if (!hasThinking(r)) continue; // 静默忽略开关：试下一格式
        // 命中：追加一次 off 探测，确认思考能否关闭
        let offUnsupported = false;
        if (f.off) {
            try {
                const off = await chatOnce(baseUrl, headers, id, f.off);
                if (off.ok && hasThinking(off)) offUnsupported = true;
            } catch {
                /* 保持「可关」的默认假设 */
            }
        }
        const cap: Capability & { failed?: boolean } = {
            reasoning: true,
            thinkingFormat: f.format,
            offUnsupported,
        };
        // 强度档位探测：仅对「pi 会发档位参数」的格式（openai/deepseek）且开关打开时执行
        if (levelsEnabled) {
            if (f.format === "openai") {
                cap.thinkingLevelMap = await probeLevelsFor(baseUrl, headers, id, {});
            } else if (f.format === "deepseek") {
                cap.thinkingLevelMap = await probeLevelsFor(baseUrl, headers, id, { thinking: { type: "enabled" } });
            }
        }
        return cap;
    }
    return gotResponse ? { reasoning: false } : { reasoning: false, failed: true };
}

async function fetchModelIds(baseUrl: string, headers: Record<string, string>): Promise<string[]> {
    const res = await fetch(`${baseUrl}/models`, {
        headers,
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`GET /models -> HTTP ${res.status}`);
    const payload = (await res.json()) as { data?: Array<{ id?: string }> };
    const chat = (payload?.data ?? [])
        .map((m) => m?.id)
        .filter((id): id is string => typeof id === "string")
        .filter((id) => !SKIP_RE.test(id));
    if (chat.length === 0) throw new Error("平台未返回对话模型");
    return chat;
}

// ---------------------------------------------------------------- 本地转发器（校外 SSH 隧道，自动感知）

/** 隧道可选覆盖项。所有字段都有默认值，通常整个 forward 都不用写 */
interface ForwardConfig {
    host?: string;      // 隧道所在主机，默认 127.0.0.1；pi 在容器内、隧道在宿主机时填宿主机网桥 IP（如 172.17.0.1）
    tunnelPort?: number; // ssh -N -L <tunnelPort>:token.xmu.edu.cn:443 user@跳板 的本地端口，默认 8444
    upstream?: string;   // 平台真实入口，默认取 baseUrl（如 https://token.xmu.edu.cn/v1）
    listen?: string;     // 本地转发器监听地址，默认 127.0.0.1
    ca?: string;         // 可选：上游 CA 证书 PEM 路径（企业内网 CA 等场景，公网证书不用配）
}

/** 本地回环端口探测：连得上 = ssh 隧道在跑。ECONNREFUSED 立即返回，毫秒级；其余错误/超时按无隧道 */
function isPortListening(host: string, port: number, timeoutMs = 500): Promise<boolean> {
    return new Promise((resolve) => {
        const sock = net.connect({ host, port });
        const done = (v: boolean): void => {
            sock.destroy();
            resolve(v);
        };
        sock.setTimeout(timeoutMs, () => done(false));
        sock.once("connect", () => done(true));
        sock.once("error", () => done(false));
    });
}

async function startForwarder(
    cfg: ForwardConfig,
): Promise<{ server: http.Server; baseUrl: string }> {
    const up = new URL(cfg.upstream!);
    const upHost = cfg.host ?? "127.0.0.1"; // 隧道所在主机（容器场景 ≠ 127.0.0.1）
    const serverName = up.hostname; // TLS SNI 与证书校验都用真域名，与 TCP 目标（隧道端口）解耦
    const agent = new https.Agent({
        keepAlive: true,
        maxSockets: 8,
        ...(cfg.ca ? { ca: [readFileSync(cfg.ca, "utf8")] } : {}),
        checkServerIdentity: (_host: string, cert: tls.PeerCertificate) =>
            tls.checkServerIdentity(serverName, cert),
    });
    const upstreamPrefix = up.pathname.replace(/\/+$/, ""); // 如 /v1
    const server = http.createServer((req, res) => {
        const headers: Record<string, string | string[]> = {};
        for (const [k, v] of Object.entries(req.headers)) {
            const lk = k.toLowerCase();
            if (lk === "host" || lk === "connection" || lk === "keep-alive" || lk === "transfer-encoding") continue;
            if (v !== undefined) headers[k] = v;
        }
        headers.host = serverName; // 网关按 Host 头路由
        const upReq = https.request(
            {
                host: upHost,
                port: cfg.tunnelPort,
                servername: serverName,
                path: `${upstreamPrefix}${req.url}`,
                method: req.method,
                headers,
                agent,
            },
            (upRes) => {
                const out: Record<string, string | string[]> = {};
                for (const [k, v] of Object.entries(upRes.headers)) {
                    const lk = k.toLowerCase();
                    if (lk === "transfer-encoding" || lk === "connection" || lk === "keep-alive") continue;
                    if (v !== undefined) out[k] = v;
                }
                res.writeHead(upRes.statusCode ?? 502, out);
                upRes.pipe(res); // SSE 流式透传，不缓冲
            },
        );
        upReq.on("error", (err) => {
            if (!res.headersSent) {
                res.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
                res.end(`[xmu-forward] 上游不可达（隧道 ${upHost}:${cfg.tunnelPort} 在运行吗？）：${err.message}`);
            } else {
                res.end();
            }
        });
        req.pipe(upReq);
    });
    return await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, cfg.listen ?? "127.0.0.1", () => {
            const addr = server.address();
            const port = typeof addr === "object" && addr ? addr.port : 0;
            // baseUrl 不带路径前缀：pi 请求 /chat/completions，转发器统一拼上上游的 /v1 前缀
            resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
        });
    });
}

// ---------------------------------------------------------------- 注册

function buildModelEntry(
    id: string,
    o: OverrideEntry | undefined,
    probed: Capability | undefined,
): Record<string, unknown> {
    const cap: Capability = o ?? probed ?? { reasoning: false };
    const cost = o?.cost;
    const compat: Record<string, unknown> = {
        // 平台实测（2025-12，curl）：网关保持 system 角色（不认 developer）；吃 max_tokens 字段
        supportsDeveloperRole: false,
        maxTokensField: "max_tokens",
        // 网关接受 reasoning_effort；openai 格式命中时必需，显式声明不依赖 URL 自动判定
        supportsReasoningEffort: true,
    };
    if (cap.reasoning) {
        if (cap.thinkingFormat) compat.thinkingFormat = cap.thinkingFormat;
        if (cap.thinkingFormat === "deepseek") {
            // 线格式规则（非模型名规则）：DeepSeek 式开关的官方多轮回放要求，assistant 消息需带 reasoning_content
            compat.requiresReasoningContentOnAssistantMessages = true;
        }
    }
    const entry: Record<string, unknown> = {
        id,
        name: id,
        reasoning: cap.reasoning,
        input: ["text"],
        cost: { input: cost?.input ?? 0, output: cost?.output ?? 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: cap.contextWindow ?? 128_000,
        maxTokens: cap.maxTokens ?? 32_768,
        compat,
    };
    // thinkingLevelMap 是 model 顶层字段（pi-ai types.d.ts），不在 compat 里：
    //   off: null        → 过滤 off 档（思考关不掉的模型）
    //   <level>: null    → 隐藏被网关拒收的强度档
    //   xhigh: "xhigh"   → xhigh 档默认不出现，显式映射后才显示
    const levelMap: Record<string, string | null> = {};
    if (cap.reasoning && cap.offUnsupported) levelMap.off = null;
    if (cap.thinkingLevelMap) Object.assign(levelMap, cap.thinkingLevelMap);
    if (cap.reasoning && Object.keys(levelMap).length > 0) entry.thinkingLevelMap = levelMap;
    return entry;
}

// ---------------------------------------------------------------- 主入口

export default async function (pi: ExtensionAPI): Promise<void> {
    const root = findProjectRoot();
    const piDir = path.join(root, ".pi");
    const manualFile = path.join(piDir, "xmu-models.json");
    const cacheFile = path.join(piDir, "xmu-models.cache.json");

    const key = resolveApiKey(piDir);
    if (!key) {
        console.error("[xmu] 未找到 XMU_API_KEY 环境变量或 .pi/xmu.key，跳过词元平台注册");
        return;
    }
    const headers = { Authorization: `Bearer ${key}` };

    const manual = readJson<ManualConfig>(manualFile) ?? {};
    const overrides = manual.overrides ?? {};
    const probeEnabled = manual.probe !== false;
    const levelsEnabled = manual.probeLevels === true;
    const ttlHours = manual.ttlHours ?? DEFAULT_TTL_HOURS;

    // 平台入口：人工配置 > 环境变量 XMU_BASE_URL > 默认值
    let baseUrl = (manual.baseUrl ?? process.env.XMU_BASE_URL ?? DEFAULT_BASE_URL).replace(/\/+$/, "");

    // 隧道自动感知（校内/校外同一份配置）：隧道端口有监听（ssh -L 在跑）→ 经本地转发器
    // 走隧道（TLS 按 upstream 真域名校验）；无监听 → 直连。毫秒级探测，校内零开销。
    // 容器场景：pi 在 Docker 内、隧道在宿主机 → XMU_TUNNEL_HOST/forward.host 填宿主机网桥 IP。
    const tunnelHost =
        manual.forward?.host ?? process.env.XMU_TUNNEL_HOST ?? "127.0.0.1";
    const tunnelPort =
        manual.forward?.tunnelPort ?? (Number(process.env.XMU_TUNNEL_PORT) || DEFAULT_TUNNEL_PORT);
    let forwardServer: http.Server | undefined;
    if (await isPortListening(tunnelHost, tunnelPort)) {
        const upstream = (manual.forward?.upstream ?? baseUrl).replace(/\/+$/, "");
        try {
            const fwd = await startForwarder({
                host: tunnelHost,
                tunnelPort,
                upstream,
                listen: manual.forward?.listen,
                ca: manual.forward?.ca,
            });
            forwardServer = fwd.server;
            baseUrl = fwd.baseUrl;
            console.error(
                `[xmu] 检测到隧道 ${tunnelHost}:${tunnelPort}，经转发器走 SSH 隧道：${baseUrl} → ${upstream}`,
            );
        } catch (err) {
            console.error(`[xmu] 转发器启动失败，退回直连：${err instanceof Error ? err.message : err}`);
        }
    }
    pi.on("session_shutdown", async () => {
        forwardServer?.close();
    });

    const cache = readJson<CacheFile>(cacheFile);
    const fresh = !!cache && ageHours(cache.updatedAt) < ttlHours;

    const refreshInBackground = (): void => {
        void (async () => {
            try {
                const ids = await fetchModelIds(baseUrl, headers);
                const probes: Record<string, Capability> = {};
                if (probeEnabled) {
                    for (const id of ids) {
                        if (overrides[id]) continue; // overrides 永远优先，不浪费探测
                        const r = await probeModel(baseUrl, headers, id, levelsEnabled);
                        if (!r.failed) probes[id] = r;
                    }
                }
                writeCache(cacheFile, ids, probes);
                console.error("[xmu] 后台刷新完成，下次启动生效");
            } catch (err) {
                console.error(`[xmu] 后台刷新失败（沿用旧缓存）：${err instanceof Error ? err.message : err}`);
            }
        })();
    };

    let ids: string[];
    let probes: Record<string, Capability>;
    let mode: "cache" | "stale" | "first";

    if (cache) {
        ids = Array.isArray(cache.ids) ? cache.ids : [];
        probes = cache.probes ?? {};
        mode = fresh ? "cache" : "stale";
    } else {
        // 首次：阻塞拉列表 + 并行探测未知模型（一次性成本，之后走缓存）
        ids = await fetchModelIds(baseUrl, headers).catch((err) => {
            console.error(`[xmu] 拉取模型列表失败，跳过注册：${err instanceof Error ? err.message : err}`);
            return [] as string[];
        });
        probes = {};
        if (ids.length > 0 && probeEnabled) {
            await Promise.all(
                ids
                    .filter((id) => !overrides[id])
                    .map(async (id) => {
                        const r = await probeModel(baseUrl, headers, id, levelsEnabled);
                        if (!r.failed) probes[id] = r;
                    }),
            );
        }
        mode = "first";
        if (ids.length > 0) writeCache(cacheFile, ids, probes);
    }

    const models = ids.map((id) => buildModelEntry(id, overrides[id], probes[id]));
    if (models.length === 0) {
        if (mode !== "first") console.error("[xmu] 缓存为空且拉取列表失败，跳过注册");
        return;
    }
    pi.registerProvider("xmu", { baseUrl, apiKey: key, api: "openai-completions", models });

    if (mode === "cache") {
        console.error(
            `[xmu] 使用本地缓存（${fmtAge(cache!.updatedAt)}）：${models.length} 个模型，本次 0 网络请求`,
        );
    } else if (mode === "stale") {
        console.error(
            `[xmu] 缓存已过期（${fmtAge(cache!.updatedAt)}）：先用旧数据注册 ${models.length} 个模型，后台重新探测中`,
        );
        refreshInBackground();
    } else {
        console.error(
            `[xmu] 首次初始化完成：${models.length} 个模型，探测结果已写入 ${path.basename(cacheFile)}`,
        );
    }

    // 手动刷新命令：删缓存 + 立即后台重探测，重启 pi 生效
    pi.registerCommand("xmu-reprobe", {
        description: "词元平台：清除探测缓存并重新探测模型思考能力（重启 pi 后生效）",
        handler: async (_args, ctx) => {
            try {
                if (existsSync(cacheFile)) unlinkSync(cacheFile);
            } catch {
                /* 忽略删除失败 */
            }
            refreshInBackground();
            ctx.ui.notify("词元平台缓存已清除，后台重新探测中；重启 pi 后生效", "info");
        },
    });
}
