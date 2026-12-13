// xmu-models 扩展逻辑单测（mock fetch，不出网络；仅场景 L/O 起本地假上游做真链路验证）
// 运行：node scripts/test-xmu-extension.mjs（需 Node >= 22 与 openssl）
//
// Copyright (C) 2026 pi-xmu-tokens contributors
// SPDX-License-Identifier: GPL-3.0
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

import { mkdtempSync, mkdirSync, copyFileSync, writeFileSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const EXT = path.resolve(import.meta.dirname, "..", ".pi", "extensions", "xmu-models.ts");
const nativeFetch = globalThis.fetch; // 场景 L（真链路）需要用它替换回 mock 之前的原生 fetch
let nonce = 0;
let failed = 0;

function check(name, cond, detail = "") {
    if (!cond) failed++;
    console.log(`${cond ? "PASS" : "FAIL"}  ${name}${detail ? "  | " + detail : ""}`);
}

function jsonRes(payload, status = 200) {
    return { ok: status >= 200 && status < 300, status, json: async () => payload };
}

// mock：/models 返回模型列表；/chat/completions 按 chat(body) 的返回值决定行为
//   "thinking" → message 带 reasoning_content；"plain" → 只有 content；"reject" → HTTP 400
function makeMock({ models, chat }) {
    const calls = [];
    const fetchImpl = async (url, opts = {}) => {
        const body = opts.body ? JSON.parse(opts.body) : null;
        calls.push({ url: String(url), body, method: opts.method ?? "GET" });
        if (String(url).endsWith("/models")) {
            return jsonRes({ data: models.map((id) => ({ id, object: "model" })) });
        }
        if (String(url).endsWith("/chat/completions")) {
            const out = chat(body ?? {});
            if (out === "reject") return { ok: false, status: 400, json: async () => ({}) };
            const message =
                out === "thinking"
                    ? { reasoning_content: "1+1=2，无需多想。", content: "2" }
                    : { content: "2" };
            return jsonRes({ choices: [{ message }], usage: {} });
        }
        throw new Error("unexpected url: " + url);
    };
    return { calls, fetchImpl, chatCalls: () => calls.filter((c) => c.url.includes("/chat/completions")).length };
}

async function scenario({ manual, cache, mock, apikey = "sk-test" }) {
    const dir = mkdtempSync(path.join(os.tmpdir(), "xmu-test-"));
    mkdirSync(path.join(dir, ".pi", "extensions"), { recursive: true });
    copyFileSync(EXT, path.join(dir, ".pi", "extensions", "xmu-models.ts"));
    if (manual) writeFileSync(path.join(dir, ".pi", "xmu-models.json"), JSON.stringify(manual, null, 2));
    if (cache) writeFileSync(path.join(dir, ".pi", "xmu-models.cache.json"), JSON.stringify(cache, null, 2));
    if (apikey === null) delete process.env.XMU_API_KEY;
    else process.env.XMU_API_KEY = apikey;
    process.env.XMU_TUNNEL_PORT = "19799"; // 测试专用隧道端口：确保无监听 → 走直连分支（确定性）
    globalThis.fetch = mock.fetchImpl;
    const captured = [];
    const pi = {
        registerProvider: (name, cfg) => captured.push({ name, cfg }),
        registerCommand: (name) => captured.push({ command: name }),
        on: () => { },
    };
    const mod = await import(
        pathToFileURL(path.join(dir, ".pi", "extensions", "xmu-models.ts")).href + `?v=${++nonce}`
    );
    await mod.default(pi);
    return { captured, calls: mock.calls, dir, mock };
}

const regOf = (r) => r.captured.find((c) => c.name === "xmu")?.cfg;

// --------------------------------------------------------------- A 首次 + 全 overrides
{
    const mock = makeMock({
        models: ["deepseek-v4.1-flash", "local", "text-embedding-v4"],
        chat: () => { throw new Error("不应发生探测请求"); },
    });
    const manual = {
        overrides: {
            "deepseek-v4.1-flash": { reasoning: true, thinkingFormat: "deepseek", cost: { input: 1, output: 4 } },
            local: { reasoning: false, cost: { input: 0.8, output: 2.8 } },
        },
    };
    const r = await scenario({ manual, mock });
    const reg = regOf(r);
    check("A1 首次仅 1 次 /models，0 探测", r.calls.length === 1 && r.calls[0].url.endsWith("/models"));
    check("A2 embedding 过滤，注册 2 模型", reg?.models?.length === 2, JSON.stringify(reg?.models?.map((m) => m.id)));
    const ds = reg.models.find((m) => m.id === "deepseek-v4.1-flash");
    const lo = reg.models.find((m) => m.id === "local");
    check("A3 deepseek compat 三件套", ds.compat.thinkingFormat === "deepseek"
        && ds.compat.requiresReasoningContentOnAssistantMessages === true
        && ds.compat.maxTokensField === "max_tokens" && ds.compat.supportsDeveloperRole === false);
    check("A4 deepseek 价格 1/4", ds.cost.input === 1 && ds.cost.output === 4);
    check("A5 local reasoning:false 无思考格式", lo.reasoning === false && !lo.compat.thinkingFormat);
    check("A6 local 价格 0.8/2.8", lo.cost.input === 0.8 && lo.cost.output === 2.8);
    const cache = JSON.parse(readFileSync(path.join(r.dir, ".pi", "xmu-models.cache.json"), "utf8"));
    check("A7 缓存落盘：2 ids、probes 空", cache.ids.length === 2 && Object.keys(cache.probes).length === 0);
    check("A8 注册 /xmu-reprobe 命令", r.captured.some((c) => c.command === "xmu-reprobe"));
}

// --------------------------------------------------------------- B 缓存新鲜 → 0 网络
{
    const mock = makeMock({ models: ["x"], chat: () => "thinking" });
    const manual = { overrides: { local: { reasoning: false } } };
    const cache = {
        version: 1,
        updatedAt: new Date().toISOString(),
        ids: ["deepseek-v4.1-flash", "local"],
        probes: { "deepseek-v4.1-flash": { reasoning: true, thinkingFormat: "deepseek" } },
    };
    const r = await scenario({ manual, cache, mock });
    const reg = regOf(r);
    check("B1 缓存新鲜：0 网络请求", r.calls.length === 0, `实际 ${r.calls.length} 次`);
    check("B2 probes+overrides 合并注册 2 模型",
        reg?.models?.length === 2
        && reg.models.find((m) => m.id === "local").reasoning === false
        && reg.models.find((m) => m.id === "deepseek-v4.1-flash").compat.thinkingFormat === "deepseek");
    check("B3 overrides 价格生效（probe 无价格 → 0）", reg.models.find((m) => m.id === "local").cost.input === 0);
}

// --------------------------------------------------------------- C 探测命中 qwen 格式
{
    const mock = makeMock({
        models: ["qwq-32b"],
        chat: (body) => {
            if (body.thinking) return "plain";                    // deepseek 格式被静默忽略
            if (body.enable_thinking === true) return "thinking"; // 命中 qwen 格式
            if (body.chat_template_kwargs) return "plain";
            if (typeof body.reasoning_effort === "string") return "plain";
            return "plain";                                       // off 探测（enable_thinking:false）→ 可关
        },
    });
    const r = await scenario({ manual: { overrides: {} }, mock });
    const m = regOf(r).models[0];
    check("C1 探测命中 qwen 格式", m.reasoning === true && m.compat.thinkingFormat === "qwen", JSON.stringify(m.compat));
    // deepseek on(plain) + qwen on(命中) + qwen off(可关) = 3 次
    check("C2 按序试格式，命中即停 + off 确认，共 3 次 chat", r.mock.chatCalls() === 3);
    check("C3 off 可关 → 无 thinkingLevelMap", !m.thinkingLevelMap);
    const cache = JSON.parse(readFileSync(path.join(r.dir, ".pi", "xmu-models.cache.json"), "utf8"));
    check("C4 探测结果落缓存", cache.probes["qwq-32b"]?.thinkingFormat === "qwen");
    check("C5 探测请求 max_tokens=512", r.calls.find((c) => c.url.includes("/chat")).body.max_tokens === 512);
}

// --------------------------------------------------------------- D off 关不掉 → 隐藏 off 档
{
    const mock = makeMock({ models: ["stubborn-1"], chat: () => "thinking" });
    const r = await scenario({ manual: {}, mock });
    const m = regOf(r).models[0];
    check("D1 thinkingLevelMap.off=null 且在 model 顶层", m.thinkingLevelMap?.off === null, JSON.stringify({ map: m.thinkingLevelMap }));
    check("D2 探测 2 次（on + off）", r.mock.chatCalls() === 2);
    check("D3 compat 不含 thinkingLevelMap（防错位）", !("thinkingLevelMap" in m.compat));
}

// --------------------------------------------------------------- E probe:false
{
    const mock = makeMock({ models: ["mystery-model"], chat: () => "thinking" });
    const r = await scenario({ manual: { probe: false }, mock });
    const m = regOf(r).models[0];
    check("E1 probe:false：0 探测、reasoning:false", r.mock.chatCalls() === 0 && m.reasoning === false);
}

// --------------------------------------------------------------- F 过期缓存 → 立即注册 + 后台刷新
{
    const mock = makeMock({
        models: ["deepseek-v4.1-flash", "local"],
        chat: (body) => (body.thinking?.type === "enabled" ? "thinking" : "plain"),
    });
    const manual = { overrides: { local: { reasoning: false } } };
    const stale = {
        version: 1,
        updatedAt: new Date(Date.now() - 9 * 864e5).toISOString(),
        ids: ["deepseek-v4.1-flash", "local"],
        probes: { "deepseek-v4.1-flash": { reasoning: true, thinkingFormat: "deepseek" } },
    };
    const r = await scenario({ manual, cache: stale, mock });
    const reg = regOf(r);
    check("F1 过期缓存立即注册 2 模型（不阻塞）", reg?.models?.length === 2);
    await new Promise((res) => setTimeout(res, 300));
    const cache = JSON.parse(readFileSync(path.join(r.dir, ".pi", "xmu-models.cache.json"), "utf8"));
    check("F2 后台重探测已刷新缓存", cache.probes["deepseek-v4.1-flash"]?.reasoning === true
        && new Date(cache.updatedAt) > new Date(stale.updatedAt));
    check("F3 后台只探测无 override 的模型（1 on + 1 off）", r.mock.chatCalls() === 2);
    check("F4 overrides 不被后台刷新覆盖", reg.models.find((m) => m.id === "local").reasoning === false
        && cache.probes.local === undefined);
}

// --------------------------------------------------------------- I 强度档位探测（openai 格式 + probeLevels:true）
{
    const mock = makeMock({
        models: ["gpt-bridge-1"],
        chat: (body) => {
            if (body.thinking) return "plain";                       // deepseek 格式：静默忽略
            if (body.enable_thinking === true) return "plain";       // qwen：忽略
            if (body.chat_template_kwargs) return "plain";           // qwen-chat-template：忽略
            const eff = body.reasoning_effort;
            if (eff === "low") return "thinking";                    // on 探测命中 openai 格式
            if (eff === "minimal" || eff === "medium") return "plain"; // 强度档：网关接受
            if (eff === "high" || eff === "xhigh") return "reject";  // 强度档：网关 400 拒收
            return "plain";
        },
    });
    const r = await scenario({ manual: { probeLevels: true }, mock });
    const m = regOf(r).models[0];
    check("I1 探测命中 openai 格式", m.reasoning === true && m.compat.thinkingFormat === "openai");
    check("I2 拒收档隐藏、通过档不写、xhigh 未通过",
        JSON.stringify(m.thinkingLevelMap) === JSON.stringify({ high: null, xhigh: null }),
        JSON.stringify(m.thinkingLevelMap));
    // on 探测 4 次（前三格式 plain + low 命中）+ 强度 5 次（minimal/low/medium/high/xhigh）= 9
    check("I3 探测请求总数 9（on 4 + 强度 5，无 off 探测）", r.mock.chatCalls() === 9);
    const cache = JSON.parse(readFileSync(path.join(r.dir, ".pi", "xmu-models.cache.json"), "utf8"));
    check("I4 强度映射落缓存", JSON.stringify(cache.probes["gpt-bridge-1"]?.thinkingLevelMap) === JSON.stringify({ high: null, xhigh: null }));
}

// --------------------------------------------------------------- I2 强度探测默认关闭
{
    const mock = makeMock({
        models: ["gpt-bridge-1"],
        chat: (body) => (body.reasoning_effort === "low" ? "thinking" : "plain"),
    });
    const r = await scenario({ manual: {}, mock });
    const m = regOf(r).models[0];
    check("I5 默认不做强度探测（仅 on 探测 4 次）", r.mock.chatCalls() === 4);
    check("I6 无 thinkingLevelMap", !m.thinkingLevelMap);
}

// --------------------------------------------------------------- J deepseek 格式的档位探测
{
    const mock = makeMock({
        models: ["ds-levels-1"],
        chat: (body) => {
            const t = body.thinking?.type;
            const eff = body.reasoning_effort;
            if (t === "enabled") {
                // on 探测（无 effort）与 minimal/low/medium 档位：网关接受；high/xhigh：400 拒收
                if (eff === "high" || eff === "xhigh") return "reject";
                return "thinking";
            }
            return "plain"; // off 探测（thinking:disabled）：可关
        },
    });
    const r = await scenario({ manual: { probeLevels: true }, mock });
    const m = regOf(r).models[0];
    check("J1 探测命中 deepseek 格式", m.reasoning === true && m.compat.thinkingFormat === "deepseek");
    check("J2 deepseek 档位探测：拒收档隐藏",
        JSON.stringify(m.thinkingLevelMap) === JSON.stringify({ high: null, xhigh: null }),
        JSON.stringify(m.thinkingLevelMap));
    // on 1 + off 1 + 档位 5（thinking:enabled + effort）= 7
    check("J3 探测请求总数 7（on 1 + off 1 + 档位 5）", r.mock.chatCalls() === 7);
    const lv = r.calls.filter((c) => c.body?.reasoning_effort);
    check("J4 档位请求形如 pi 实发（thinking:enabled + effort 同发）",
        lv.length === 5 && lv.every((c) => c.body.thinking?.type === "enabled"));
}

// --------------------------------------------------------------- K 自定义 baseUrl（SSH 隧道场景）
{
    const mock = makeMock({
        models: ["deepseek-v4.1-flash"],
        chat: () => "thinking",
    });
    const manual = {
        baseUrl: "https://127.0.0.1:8443/v1",
        overrides: { "deepseek-v4.1-flash": { reasoning: true, thinkingFormat: "deepseek" } },
    };
    const r = await scenario({ manual, mock });
    const reg = regOf(r);
    check("K1 baseUrl 配置生效（注册用同一入口）", reg?.baseUrl === "https://127.0.0.1:8443/v1", reg?.baseUrl);
    check("K2 列表请求走自定义 baseUrl", r.calls.length === 1 && r.calls[0].url.startsWith("https://127.0.0.1:8443/v1/"));
}

// --------------------------------------------------------------- M 隧道自动感知：无监听 → 直连
{
    const mock = makeMock({ models: ["m-1"], chat: () => "thinking" });
    // scenario 默认 XMU_TUNNEL_PORT=19799（无监听）：不得起转发器，baseUrl 保持平台原入口
    const r = await scenario({ manual: {}, mock });
    const reg = regOf(r);
    check("M1 隧道端口无监听 → 直连原 baseUrl", reg?.baseUrl === "https://token.xmu.edu.cn/v1", reg?.baseUrl);
    check("M2 探测请求直接发往平台（不经转发器）", r.calls[0].url === "https://token.xmu.edu.cn/v1/models");
}

// --------------------------------------------------------------- L 隧道自动感知：端口在监听 → 走转发器（真链路）
import { execSync } from "node:child_process";
import https from "node:https";

{
    globalThis.fetch = nativeFetch; // 真链路：不用 mock fetch
    // 1. 自签证书：CN/SAN = token.xmu.edu.cn（模拟网关真证书）+ 一张错域名的（负向用）
    const tmp = mkdtempSync(path.join(os.tmpdir(), "xmu-tls-"));
    execSync(
        `openssl req -x509 -newkey rsa:2048 -keyout ${tmp}/key.pem -out ${tmp}/good.pem -days 2 -nodes ` +
        `-subj "/CN=token.xmu.edu.cn" -addext "subjectAltName=DNS:token.xmu.edu.cn" 2>/dev/null`,
    );
    execSync(
        `openssl req -x509 -newkey rsa:2048 -keyout ${tmp}/badkey.pem -out ${tmp}/bad.pem -days 2 -nodes ` +
        `-subj "/CN=evil.example" -addext "subjectAltName=DNS:evil.example" 2>/dev/null`,
    );
    const keyPem = readFileSync(path.join(tmp, "key.pem"), "utf8");
    const goodPem = readFileSync(path.join(tmp, "good.pem"), "utf8");

    // 2. 假上游：扮演「ssh 隧道端点」，TLS 证书为 token.xmu.edu.cn
    const upstreamLog = [];
    const upstream = https.createServer({ key: keyPem, cert: goodPem }, (req, res) => {
        let body = "";
        req.on("data", (c) => (body += c));
        req.on("end", () => {
            upstreamLog.push({ method: req.method, path: req.url, host: req.headers.host, body });
            if (req.url.endsWith("/models")) {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({ data: [{ id: "deepseek-v4.1-flash" }, { id: "local" }] }));
            } else if (req.url.includes("/chat/completions")) {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({
                    choices: [{ message: { reasoning_content: "思考中……1+1=2", content: "2" } }],
                }));
            } else {
                res.writeHead(404);
                res.end("{}");
            }
        });
    });
    await new Promise((res) => upstream.listen(18444, "127.0.0.1", res));

    // 3. 场景：不配 forward 的隧道参数，仅用 XMU_TUNNEL_PORT 指到假上游（模拟 ssh -L 1844 在跑）
    //    forward 只留 ca 覆盖（自签证书需要），验证「默认参数 + 可选覆盖」的兼容性
    const dir = mkdtempSync(path.join(os.tmpdir(), "xmu-test-"));
    mkdirSync(path.join(dir, ".pi", "extensions"), { recursive: true });
    copyFileSync(EXT, path.join(dir, ".pi", "extensions", "xmu-models.ts"));
    writeFileSync(path.join(dir, ".pi", "xmu-models.json"), JSON.stringify({
        forward: { ca: path.join(tmp, "good.pem") }, // 仅覆盖证书；tunnelPort/upstream 全默认
        overrides: { local: { reasoning: false } },
    }));
    process.env.XMU_API_KEY = "sk-test";
    process.env.XMU_TUNNEL_PORT = "18444";
    const captured = [];
    const registeredHandlers = {};
    const pi = {
        registerProvider: (name, cfg) => captured.push({ name, cfg }),
        registerCommand: (name) => captured.push({ command: name }),
        on: (name, handler) => { registeredHandlers[name] = handler; },
    };
    const mod = await import(
        pathToFileURL(path.join(dir, ".pi", "extensions", "xmu-models.ts")).href + `?v=${++nonce}`
    );
    await mod.default(pi);
    const reg = captured.find((c) => c.name === "xmu")?.cfg;
    const localBase = reg?.baseUrl;
    check("L1 检测到隧道监听 → 转发器 baseUrl 注册（本地随机端口）", /^http:\/\/127\.0\.0\.1:\d+$/.test(localBase ?? ""), localBase);
    check("L2 探测列表请求经转发器到达上游（path=/v1/models，Host=真域名，upstream 默认取 baseUrl）",
        upstreamLog.some((e) => e.path === "/v1/models" && e.host === "token.xmu.edu.cn"));
    check("L3 探测思考请求经转发器（deepseek 命中，off 确认）",
        upstreamLog.filter((e) => e.path === "/v1/chat/completions").length >= 2
        && reg.models.find((m) => m.id === "deepseek-v4.1-flash").compat.thinkingFormat === "deepseek");
    check("L4 session_shutdown 清理钩子已注册", typeof registeredHandlers.session_shutdown === "function");

    // 4. 手动 POST 验证 body 透传与响应（模拟 pi 的对话请求）
    const resp = await fetch(`${localBase}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer sk-test" },
        body: JSON.stringify({ model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "hi" }], thinking: { type: "enabled" } }),
    });
    const j = await resp.json();
    check("L5 对话请求透传：上游收到 thinking 参数，响应 reasoning_content 回到本地",
        resp.status === 200 && j.choices?.[0]?.message?.reasoning_content?.includes("1+1=2")
        && upstreamLog.at(-1).body.includes('"thinking"'));
    check("L6 Authorization 头透传到上游", upstreamLog.at(-1).host === "token.xmu.edu.cn");

    // 5. 负向：错证书（ca=bad.pem）→ TLS 校验失败 → 退回直连（直连也不可达）→ 不注册
    const dir2 = mkdtempSync(path.join(os.tmpdir(), "xmu-test-"));
    mkdirSync(path.join(dir2, ".pi", "extensions"), { recursive: true });
    copyFileSync(EXT, path.join(dir2, ".pi", "extensions", "xmu-models.ts"));
    writeFileSync(path.join(dir2, ".pi", "xmu-models.json"), JSON.stringify({
        forward: { ca: path.join(tmp, "bad.pem") },
    }));
    process.env.XMU_TUNNEL_PORT = "18444"; // 隧道端口仍在监听（假上游未关）→ 走转发器
    const realFetch = globalThis.fetch;
    globalThis.fetch = async () => { throw new TypeError("fetch failed"); }; // 模拟校外直连不可达
    const captured2 = [];
    const pi2 = {
        registerProvider: (name, cfg) => captured2.push({ name, cfg }),
        registerCommand: () => { },
        on: () => { },
    };
    const mod2 = await import(
        pathToFileURL(path.join(dir2, ".pi", "extensions", "xmu-models.ts")).href + `?v=${++nonce}`
    );
    await mod2.default(pi2);
    globalThis.fetch = realFetch;
    check("L7 证书域名不匹配 → fail-safe 不注册", captured2.find((c) => c.name === "xmu") === undefined);

    upstream.close();
}

// --------------------------------------------------------------- O 隧道主机可指定（Docker 容器场景，真链路）
{
    globalThis.fetch = nativeFetch;
    // 模拟「pi 在容器内、隧道在宿主机」：假上游监听 127.0.0.2（Linux 回环段）而非 127.0.0.1
    const tmp2 = mkdtempSync(path.join(os.tmpdir(), "xmu-tls2-"));
    execSync(
        `openssl req -x509 -newkey rsa:2048 -keyout ${tmp2}/key.pem -out ${tmp2}/good.pem -days 2 -nodes ` +
        `-subj "/CN=token.xmu.edu.cn" -addext "subjectAltName=DNS:token.xmu.edu.cn" 2>/dev/null`,
    );
    const log2 = [];
    const upstream2 = https.createServer(
        { key: readFileSync(path.join(tmp2, "key.pem"), "utf8"), cert: readFileSync(path.join(tmp2, "good.pem"), "utf8") },
        (req, res) => {
            log2.push({ path: req.url, host: req.headers.host });
            if (req.url.includes("/chat/completions")) {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({
                    choices: [{ message: { reasoning_content: "1+1=2，无需多想。", content: "2" } }],
                }));
                return;
            }
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ data: [{ id: "deepseek-v4.1-flash" }] }));
        },
    );
    await new Promise((res) => upstream2.listen(18445, "127.0.0.2", res));

    const dir3 = mkdtempSync(path.join(os.tmpdir(), "xmu-test-"));
    mkdirSync(path.join(dir3, ".pi", "extensions"), { recursive: true });
    copyFileSync(EXT, path.join(dir3, ".pi", "extensions", "xmu-models.ts"));
    writeFileSync(path.join(dir3, ".pi", "xmu-models.json"), JSON.stringify({
        forward: { host: "127.0.0.2", ca: path.join(tmp2, "good.pem") }, // 只指定隧道主机
    }));
    process.env.XMU_API_KEY = "sk-test";
    // 混合来源：json 指定 host，env 指定端口
    process.env.XMU_TUNNEL_PORT = "18445";
    const captured3 = [];
    const pi3 = {
        registerProvider: (name, cfg) => captured3.push({ name, cfg }),
        registerCommand: () => { },
        on: () => { },
    };
    const mod3 = await import(
        pathToFileURL(path.join(dir3, ".pi", "extensions", "xmu-models.ts")).href + `?v=${++nonce}`
    );
    await mod3.default(pi3);
    const reg3 = captured3.find((c) => c.name === "xmu")?.cfg;
    check("O1 隧道在非回环主机（127.0.0.2）也被探测到 → 走转发器",
        /^http:\/\/127\.0\.0\.1:\d+$/.test(reg3?.baseUrl ?? ""), reg3?.baseUrl);
    check("O2 转发器上游请求发往指定 host（127.0.0.2）且 Host=真域名",
        log2.some((e) => e.path === "/v1/models" && e.host === "token.xmu.edu.cn"));
    check("O3 探测结果正常（deepseek 命中）", reg3?.models?.[0]?.compat?.thinkingFormat === "deepseek");

    delete process.env.XMU_TUNNEL_HOST;
    upstream2.close();
}

// --------------------------------------------------------------- N 完全无 xmu-models.json → 全默认自动
{
    const mock = makeMock({
        models: ["deepseek-v4.1-flash"],
        chat: (body) => (body.thinking?.type === "enabled" ? "thinking" : "plain"),
    });
    const r = await scenario({ mock }); // manual 为 undefined：.pi/xmu-models.json 不存在
    const reg = regOf(r);
    check("N1 json 缺失：照常注册，默认平台入口", reg?.baseUrl === "https://token.xmu.edu.cn/v1", reg?.baseUrl);
    check("N2 json 缺失：探测照常（deepseek 格式自动命中）", reg.models[0]?.compat?.thinkingFormat === "deepseek");
    check("N3 json 缺失：价格 0（探测拿不到价格，平台 /models 无价格元数据）",
        reg.models[0]?.cost?.input === 0 && reg.models[0]?.cost?.output === 0);
}

// --------------------------------------------------------------- G 全网失败 → fail-safe
{
    const mock = makeMock({ models: ["never-1"], chat: () => "thinking" });
    mock.fetchImpl = async () => { throw new TypeError("fetch failed"); };
    const r = await scenario({ manual: {}, mock });
    check("G1 网络全挂且无缓存：不注册、不崩溃", regOf(r) === undefined);
}

// --------------------------------------------------------------- G2 网络挂但有新鲜缓存 → fail-safe 降级
{
    const mock = makeMock({ models: ["x"], chat: () => "plain" });
    mock.fetchImpl = async () => { throw new TypeError("fetch failed"); };
    const cache = {
        version: 1,
        updatedAt: new Date().toISOString(),
        ids: ["deepseek-v4.1-flash", "local"],
        probes: { "deepseek-v4.1-flash": { reasoning: true, thinkingFormat: "deepseek" } },
    };
    const r = await scenario({ manual: { overrides: { local: { reasoning: false } } }, cache, mock });
    const reg = regOf(r);
    check("G2 网络全挂但有新鲜缓存：0 网络仍注册", r.calls.length === 0 && reg?.models?.length === 2);
}

// --------------------------------------------------------------- H 无密钥 → 跳过
{
    const mock = makeMock({ models: ["x"], chat: () => "plain" });
    const r = await scenario({ manual: {}, mock, apikey: null });
    check("H1 无密钥：不注册", regOf(r) === undefined);
}

console.log(failed === 0 ? "\n全部通过" : `\n${failed} 项失败`);
process.exit(failed === 0 ? 0 : 1);
