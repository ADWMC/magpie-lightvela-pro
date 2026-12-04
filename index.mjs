// LightVela（国内版 + 国际版）→ an OpenAI-compatible provider for magpie / OpenCode.
//
// 一个插件同时支持 LightVela 的两个版本，登录时按你账号所在的版本选入口：
//   - 国内版（lightvela.com）：手机号短信验证码登录，或粘贴会话 token；
//   - 国际版（lightvela.ai）：只有 Google 登录，在网页登录后粘贴会话 token
//     （lc_session）；实例读取通道不可用时，还可以直接粘贴 token + API key。
//
// 登录后插件会自动把账号里那个 OpenAI 兼容端点的 API key 读出来，交给
// magpie 当一个普通 provider 用 —— 不用再手动走「云存储 → 下载 .env →
// 找 key」那一串。自动读取走的正是控制台「云存储」同款的文件通道
// （tat/session + websocket + BSON 帧），debug/exec 只作回退。会话 token
// 只用来读你自己账号的实例配置、积分与活跃进度，不外发。
//
// 额度查询、每日打卡（活跃 + 续期奖励领取）两个版本共用同一套逻辑，只是
// 接口域名不同。本插件合并自社区插件 magpie-lightvela（ikashana，MIT）
// 的国内版实现与它的国际版适配，许可证见 LICENSE。
//
// 插卡式：`magpie plugin rm lightvela-pro` 或删掉本目录即彻底消失，
// magpie 的其它 provider 与配置一概不动。

import { createServer } from "node:http"
import { createServer as createNetServer } from "node:net"
import { spawn } from "node:child_process"
import { chmodSync, existsSync, mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const PROVIDER = "lightvela-pro"

// 两个版本的端点。账号登录时选定版本，之后所有调用都按账号存下的版本走。
const EDITIONS = {
  cn: {
    id: "cn",
    label: "国内版",
    api: "https://api.lightvela.com",
    site: "https://lightvela.com",
    tokenBase: "https://token.lightvela.com/v1",
  },
  intl: {
    id: "intl",
    label: "国际版",
    api: "https://api.lightvela.ai",
    site: "https://lightvela.ai",
    tokenBase: "https://token.lightvela.ai/v1",
  },
}
const ICON = `${EDITIONS.intl.site}/lightvela-icon.png`
const SIGN_IN_TIMEOUT = 5 * 60_000
const USAGE_TTL = 5 * 60_000

// 浏览器登录：网页端把会话 token 存在 localStorage 的这个键里（与它自己调
// api.lightvela.* 时用的 Bearer 是同一张票）。浏览器登录就轮询它；读不到再兜
// 底读 lc_session cookie。
const TOKEN_STORAGE_KEY = "lightclaw-auth-token-v1"
const BROWSER_SITE = { cn: "https://lightvela.com/", intl: "https://lightvela.ai/" }

function edOf(meta) {
  return EDITIONS[meta?.edition] ?? EDITIONS.intl
}

// 登录前先声明这两个，登录后 magpie 会拿账号自己的 /v1/models 覆盖它。
const SEED_MODELS = [
  { id: "auto", name: "Auto（自动选路）", context: 128000 },
  { id: "deepseek-v4-pro-202606", name: "DeepSeek V4 Pro", context: 128000 },
]

// 平台对模型的展示名：`/v1/models` 只给 id，这里补一份好看的。
const NAMES = {
  auto: "Auto（自动选路）",
  "deepseek-v4-pro-202606": "DeepSeek V4 Pro",
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const trim = (v) => (typeof v === "string" ? v.trim() : "")
// 容错：用户可能把 `lc_session=xxx`、引号、或整段 cookie 头粘进来。
const cleanToken = (v) => {
  let s = trim(v)
  if (!s) return ""
  const m = /(?:^|[;\s])lc_session\s*=\s*([^;\s]+)/i.exec(s)
  if (m) s = m[1]
  else s = s.replace(/^lc_session\s*=\s*/i, "")
  return s.replace(/^["']|["']$/g, "").trim()
}
const nameOf = (id) => NAMES[id] || id

// ---------------------------------------------------------------- i18n
// 中/英双语。语言来源：插件 options.lang → 环境变量 LIGHTVELA_LANG / MAGPIE_LOCALE / LANG，默认 zh。
const I18N = {
  zh: {
    "login.paste.label": "粘贴会话 token（推荐，自动识别国内/国际）",
    "login.paste.prompt":
      "会话 token。已登录网页里按 F12→Console 粘 `copy(localStorage.getItem('lightclaw-auth-token-v1'))` 回车；或从 Application→Cookies→api.lightvela.ai / .com 复制 lc_session",
    "login.paste.checking": "正在校验会话 token（国内 / 国际自动识别）…",
    "login.paste.empty": "请填入会话 token（lc_session）",
    "login.paste.invalid":
      "会话 token 无效或已过期（国内/国际都验不过）。只粘 token 本身，别带 lc_session= 或引号；重新登录网页取最新值再试",
    "login.browser.label": "浏览器登录（桌面，一键）",
    "login.browser.edition": "账号所在版本",
    "login.browser.intl": "国际版 lightvela.ai",
    "login.browser.cn": "国内版 lightvela.com",
    "login.sms.label": "手机验证码（国内版，容器/服务器可用）",
    "login.sms.phone": "手机号（中国大陆 11 位）",
    "login.sms.phoneInvalid": "请填写 11 位中国大陆手机号",
    "login.sms.badPhone": "手机号格式不对",
    "login.sms.sendFail": "验证码发送失败：{e}",
    "login.sms.sent": "验证码已发送到 {phone}，请输入收到的短信验证码。",
    "login.sms.needCode": "请输入短信验证码",
    "login.noToken": "登录成功，但没拿到会话 token",
    "browser.headless":
      "当前是没有图形界面的环境（服务器 / Docker / 纯 headless），浏览器登录用不了。请改用「粘贴会话 token」登录；或在有桌面/配好 DISPLAY 的机器上运行。",
    "browser.notFound":
      "没找到 Chrome / Edge / Chromium。请先装其中之一，或用环境变量 LIGHTVELA_BROWSER 指定路径；服务器上建议直接用「粘贴会话 token」登录。",
    "browser.spawnFail": "启动浏览器失败：{e}",
    "browser.instructions":
      "已弹出一个浏览器窗口（独立 profile，不影响你日常浏览器）。在窗口里登录 LightVela（{site}），登录成功后会自动完成，无需复制任何 cookie。",
    "browser.timeout": "浏览器登录没等到结果（超时或窗口被关）。再点一次重新开始，或改用粘贴 token。",
    "detect.network": "连不上 LightVela（可能是网络 / 代理）：{e}",
    "resolve.empty": "请填入 LightVela {label}的会话 token（lc_session）",
    "resolve.keyFail": "读到 key 了，但它现在调不通：{e}",
    "checkin.expired": "会话已过期，重新登录一次才能打卡",
    "checkin.claimed": "已领取续期奖励",
    "checkin.pinged": "已发打卡消息",
    "checkin.active": "今日活跃 ✓",
    "checkin.pending": "今日活跃（待平台确认）",
    "checkin.progress": "进度 {a}/{b}",
    "checkin.renewal": "续期：{r}",
    "usage.creditsPlan": "积分",
    "usage.creditsExtra": "额外积分",
    "usage.creditsTotal": "积分合计",
    "usage.invite": "邀请",
    "usage.inviteLine": "已邀请 {n} 人 · 到账 {c} 积分",
    "usage.invitePending": " · 待领 {p}",
    "usage.expired": "会话已过期（key 仍可用），重新登录可恢复积分显示",
  },
  en: {
    "login.paste.label": "Paste session token (recommended, auto-detects CN/Intl)",
    "login.paste.prompt":
      "Session token. In the signed-in web page press F12 → Console and paste `copy(localStorage.getItem('lightclaw-auth-token-v1'))`; or copy lc_session from Application → Cookies → api.lightvela.ai / .com",
    "login.paste.checking": "Verifying the session token (detecting CN / Intl)…",
    "login.paste.empty": "Enter the session token (lc_session)",
    "login.paste.invalid":
      "Session token is invalid or expired (neither CN nor Intl accepts it). Paste only the token itself, without lc_session= or quotes; sign in on the web page again for a fresh one",
    "login.browser.label": "Browser sign-in (desktop, one click)",
    "login.browser.edition": "Account edition",
    "login.browser.intl": "International lightvela.ai",
    "login.browser.cn": "China lightvela.com",
    "login.sms.label": "SMS code (China edition, works in containers/servers)",
    "login.sms.phone": "Phone (11-digit mainland China)",
    "login.sms.phoneInvalid": "Enter an 11-digit mainland China phone number",
    "login.sms.badPhone": "Invalid phone number",
    "login.sms.sendFail": "Failed to send the code: {e}",
    "login.sms.sent": "Code sent to {phone}. Enter the SMS code you received.",
    "login.sms.needCode": "Enter the SMS code",
    "login.noToken": "Signed in, but no session token was returned",
    "browser.headless":
      "No graphical session here (server / Docker / headless): browser sign-in is unavailable. Use “Paste session token” instead, or run where a desktop/DISPLAY exists.",
    "browser.notFound":
      "Chrome / Edge / Chromium not found. Install one or set LIGHTVELA_BROWSER; on a server, use “Paste session token”.",
    "browser.spawnFail": "Failed to launch the browser: {e}",
    "browser.instructions":
      "A browser window opened (isolated profile; your daily browser is untouched). Sign in to LightVela ({site}) there; it finishes automatically, no cookie copying.",
    "browser.timeout": "Browser sign-in got no result (timed out or the window was closed). Try again, or use paste token.",
    "detect.network": "Cannot reach LightVela (network / proxy?): {e}",
    "resolve.empty": "Enter the LightVela {label} session token (lc_session)",
    "resolve.keyFail": "Read the key, but it does not work right now: {e}",
    "checkin.expired": "Session expired; sign in again to check in",
    "checkin.claimed": "Renewal reward claimed",
    "checkin.pinged": "Check-in ping sent",
    "checkin.active": "Active today ✓",
    "checkin.pending": "Active today (pending confirmation)",
    "checkin.progress": "Progress {a}/{b}",
    "checkin.renewal": "Renewal: {r}",
    "usage.creditsPlan": "Credits",
    "usage.creditsExtra": "Extra credits",
    "usage.creditsTotal": "Total credits",
    "usage.invite": "Invites",
    "usage.inviteLine": "{n} invited · {c} credits earned",
    "usage.invitePending": " · {p} pending",
    "usage.expired": "Session expired (key still works); sign in again to restore the balance card",
  },
}
let LOCALE = "zh"
function setLocale(lang) {
  const s = String(lang || "").toLowerCase()
  if (s.startsWith("en")) LOCALE = "en"
  else if (s.startsWith("zh")) LOCALE = "zh"
}
function t(key, vars) {
  const m = (I18N[LOCALE] && I18N[LOCALE][key]) ?? I18N.zh[key] ?? key
  return String(m).replace(/\{(\w+)\}/g, (_, k) => (vars && vars[k] != null ? vars[k] : ""))
}

// ---------------------------------------------------------------- LightVela API

async function call(ed, path, { method = "GET", body, token, signal } = {}) {
  const attempt = async (headers) => {
    const res = await fetch(ed.api + path, {
      method,
      headers,
      signal,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    let data = null
    try {
      data = text ? JSON.parse(text) : null
    } catch {
      data = text
    }
    return { res, data }
  }
  const base = {}
  if (body !== undefined) base["Content-Type"] = "application/json"
  // 鉴权两种方式都兜住：lc_session 的值即会话令牌，Bearer 是原版一直用的
  // 方式；国际版实测仅凭 lc_session Cookie 也能调用。先 Bearer，被拒
  // （401）再换 Cookie 方式重试一次。
  let { res, data } = await attempt(token ? { ...base, Authorization: `Bearer ${token}` } : base)
  if (token && res.status === 401) {
    ;({ res, data } = await attempt({ ...base, Cookie: `lc_session=${token}` }))
  }
  if (!res.ok) {
    const raw =
      data?.error?.message ?? data?.message ?? data?.error ?? (typeof data === "string" ? data : "")
    const err = new Error(trim(String(raw)) || `LightVela answered ${res.status}`)
    err.status = res.status
    throw err
  }
  return data
}

// sessionToken 在 /auth/sms/verify 和 /auth/session 的两种外形里都见过。
function tokenOf(payload) {
  const seen = [payload, payload?.session, payload?.data, payload?.data?.session]
  for (const box of seen) {
    const t = trim(box?.sessionToken ?? box?.session_token ?? box?.token)
    if (t) return t
  }
  return ""
}

function userOf(payload) {
  return payload?.user ?? payload?.session?.user ?? payload?.data?.user ?? null
}

// 云端实例里读 .env：只要 CUSTOM_API_KEY 与 CUSTOM_BASE_URL 两行，别的都不碰。
const READ_ENV = `set -e
ENV="\${HERMES_HOME:-$HOME/.hermes}/.env"
if [ ! -f "$ENV" ]; then echo "NO_ENV"; exit 0; fi
K=$(grep -E '^[[:space:]]*CUSTOM_API_KEY=' "$ENV" | head -1 | cut -d= -f2- | tr -d '"' | tr -d '\\r')
B=$(grep -E '^[[:space:]]*CUSTOM_BASE_URL=' "$ENV" | head -1 | cut -d= -f2- | tr -d '"' | tr -d '\\r')
printf 'KEY=%s\\nBASE=%s\\n' "$K" "$B"`

// 从账号里挑一个能读的实例：Running 优先，其次任何一个。
async function pickInstance(ed, token) {
  const list = await call(ed, "/v1/instances?page=1&page_size=100", { token })
  const items = list?.data?.items ?? list?.items ?? []
  if (!Array.isArray(items) || items.length === 0) {
    throw new Error(`这个 LightVela 账号下还没有 Agent 实例，先在 ${ed.site.replace("https://", "")} 建一个再来`)
  }
  const usable = items.filter((i) => i && i.instance_id)
  const running = usable.find((i) => String(i.status).toLowerCase() === "running")
  return running ?? usable[0]
}

// ------------------------------------------------------------ 极简 BSON 编解码
// 文件通道的请求/响应帧是 BSON 文档。插件保持零依赖，这里只实现通道用到的
// 类型：double / string / 子文档 / 数组 / Binary / bool / 时间戳 / null /
// int32 / int64 / decimal128（近似读成 number）。
class BsonWriter {
  constructor() {
    this.bytes = []
  }
  u8(v) {
    this.bytes.push(v & 0xff)
  }
  i32(v) {
    const b = new Uint8Array(4)
    new DataView(b.buffer).setInt32(0, v, true)
    this.bytes.push(...b)
  }
  f64(v) {
    const b = new Uint8Array(8)
    new DataView(b.buffer).setFloat64(0, v, true)
    this.bytes.push(...b)
  }
  raw(arr) {
    for (const x of arr) this.bytes.push(x)
  }
  cstr(s) {
    this.raw(new TextEncoder().encode(s))
    this.u8(0)
  }
  str(s) {
    const e = new TextEncoder().encode(s)
    this.i32(e.length + 1)
    this.raw(e)
    this.u8(0)
  }
}

function bsonElement(w, name, value) {
  if (typeof value === "string") {
    w.u8(0x02)
    w.cstr(name)
    w.str(value)
  } else if (typeof value === "boolean") {
    w.u8(0x08)
    w.cstr(name)
    w.u8(value ? 1 : 0)
  } else if (typeof value === "number") {
    if (Number.isInteger(value) && value >= -2147483648 && value <= 2147483647) {
      w.u8(0x10)
      w.cstr(name)
      w.i32(value)
    } else {
      w.u8(0x01)
      w.cstr(name)
      w.f64(value)
    }
  } else if (value === null || value === undefined) {
    w.u8(0x0a)
    w.cstr(name)
  } else if (value instanceof Uint8Array) {
    w.u8(0x05)
    w.cstr(name)
    w.i32(value.length)
    w.u8(0)
    w.raw(value)
  } else if (Array.isArray(value)) {
    w.u8(0x04)
    w.cstr(name)
    const sub = {}
    value.forEach((v, i) => (sub[String(i)] = v))
    w.raw(bsonEncode(sub))
  } else if (typeof value === "object") {
    w.u8(0x03)
    w.cstr(name)
    w.raw(bsonEncode(value))
  } else {
    throw new Error("bson: unsupported value type")
  }
}

function bsonEncode(doc) {
  const body = new BsonWriter()
  for (const [k, v] of Object.entries(doc)) bsonElement(body, k, v)
  const head = new BsonWriter()
  head.i32(body.bytes.length + 5)
  const out = new Uint8Array(4 + body.bytes.length + 1)
  out.set(head.bytes, 0)
  out.set(body.bytes, 4)
  out[out.length - 1] = 0
  return out
}

function bsonDecode(input, offset = 0) {
  const u8 = input instanceof Uint8Array ? input : new Uint8Array(input)
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength)
  const total = dv.getInt32(offset, true)
  const end = offset + total - 1
  let p = offset + 4
  const out = {}
  const dec = new TextDecoder()
  const readCStr = () => {
    const s = p
    while (u8[p] !== 0) p++
    const str = dec.decode(u8.subarray(s, p))
    p++
    return str
  }
  const readStr = () => {
    const n = dv.getInt32(p, true)
    p += 4
    const str = dec.decode(u8.subarray(p, p + n - 1))
    p += n
    return str
  }
  while (p < end) {
    const type = u8[p++]
    const name = readCStr()
    switch (type) {
      case 0x01:
        out[name] = dv.getFloat64(p, true)
        p += 8
        break
      case 0x02:
        out[name] = readStr()
        break
      case 0x03: {
        const sub = bsonDecode(u8, p)
        out[name] = sub.value
        p += sub.length
        break
      }
      case 0x04: {
        const sub = bsonDecode(u8, p)
        const arr = []
        for (const k of Object.keys(sub.value).sort((a, b) => Number(a) - Number(b))) {
          arr.push(sub.value[k])
        }
        out[name] = arr
        p += sub.length
        break
      }
      case 0x05: {
        const n = dv.getInt32(p, true)
        p += 4
        const subtype = u8[p++]
        if (subtype === 2) {
          const inner = dv.getInt32(p, true)
          p += 4
          out[name] = u8.slice(p, p + inner)
          p += inner
        } else {
          out[name] = u8.slice(p, p + n)
          p += n
        }
        break
      }
      case 0x07:
        out[name] = [...u8.subarray(p, p + 12)].map((x) => x.toString(16).padStart(2, "0")).join("")
        p += 12
        break
      case 0x08:
        out[name] = u8[p++] !== 0
        break
      case 0x09:
      case 0x11:
      case 0x12:
        out[name] = Number(dv.getBigInt64(p, true))
        p += 8
        break
      case 0x0a:
        out[name] = null
        break
      case 0x0b:
        readCStr()
        readCStr()
        out[name] = null
        break
      case 0x0d:
        out[name] = readStr()
        break
      case 0x0f: {
        const n = dv.getInt32(p, true)
        p += n
        out[name] = null
        break
      }
      case 0x10:
        out[name] = dv.getInt32(p, true)
        p += 4
        break
      case 0x13:
        out[name] = dv.getFloat64(p, true)
        p += 16
        break
      case 0x7f:
      case 0xff:
        break
      default:
        throw new Error(`bson: unknown element type 0x${type.toString(16)}`)
    }
  }
  return { value: out, length: total }
}

// ------------------------------------------------------------ 云存储文件通道
// 控制台「云存储」对话框走的是另一套通道：先 POST /v1/instances/{id}/tat/session
// 拿连接参数，再连上腾讯云 TAT 的 websocket，用 BSON 帧读文件（PtyReadFile）。
// 它和 debug/exec 是两个独立的中继——exec 那个坏掉（502）的时候这条照常工作
// （2026-11-16 在国际版实测：列目录、读 .env 全通）。插件首选这条通道读
// .env，失败了再回退 debug/exec。
const ENV_PATH = "/home/agentuser/.hermes/.env"

function parseEnvText(text) {
  const grab = (name) => {
    const m = new RegExp(`^[ \\t]*${name}=(.*)$`, "m").exec(text)
    return trim(m?.[1]).replace(/"/g, "").replace(/\r$/, "")
  }
  return { key: grab("CUSTOM_API_KEY"), base: grab("CUSTOM_BASE_URL") }
}

async function readEnvViaFileChannel(ed, token, inst) {
  if (typeof WebSocket === "undefined") throw new Error("当前运行环境没有 WebSocket，文件通道不可用")
  const bootRes = await call(ed, `/v1/instances/${encodeURIComponent(inst.instance_id)}/tat/session`, {
    method: "POST",
    token,
  })
  const b = bootRes?.data ?? bootRes
  if (!b?.wsUrl || !b?.sessionId) throw new Error("tat/session 没有返回连接信息")
  const channelId = `file-${b.sessionId}`
  return await new Promise((resolve, reject) => {
    const ws = new WebSocket(b.wsUrl)
    ws.binaryType = "arraybuffer"
    let settled = false
    const chunks = []
    const reqId = `file_${Date.now().toString(36)}_env`
    const timer = setTimeout(() => done(new Error("文件通道超时")), 45_000)
    function done(err, text) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        ws.send(JSON.stringify({ Type: "PtyStop", Data: { SessionId: b.sessionId, ChannelId: channelId } }))
      } catch {}
      try {
        ws.close()
      } catch {}
      if (err) reject(err)
      else resolve(text)
    }
    ws.onopen = () => {
      try {
        ws.send(
          JSON.stringify({
            Type: "SessionAuth",
            Data: { Uin: b.ownerUin, AppId: b.appId, InstanceId: b.instanceId, SessionId: b.sessionId },
          }),
        )
        setTimeout(() => {
          try {
            ws.send(
              JSON.stringify({
                Type: "PtyStart",
                Data: {
                  SessionId: b.sessionId,
                  ChannelId: channelId,
                  UserName: b.username || "agentuser",
                  Cols: b.cols ?? 120,
                  Rows: b.rows ?? 32,
                  NoShell: true,
                  MaxIdleTime: b.timeoutSeconds ?? 3600,
                },
              }),
            )
          } catch {}
        }, 300)
      } catch (e) {
        done(e)
      }
    }
    ws.onmessage = (ev) => {
      let doc = null
      try {
        doc = typeof ev.data === "string" ? JSON.parse(ev.data) : bsonDecode(new Uint8Array(ev.data)).value
      } catch {
        return
      }
      const type = typeof doc?.Type === "string" ? doc.Type : ""
      if (type === "PtyError" || type === "Error") {
        done(new Error("文件通道被实例拒绝"))
        return
      }
      if (type === "PtyReady") {
        try {
          ws.send(
            bsonEncode({
              Type: "PtyReadFile",
              Data: {
                SessionId: b.sessionId,
                ChannelId: channelId,
                CustomData: reqId,
                Data: { Path: ENV_PATH, Offset: 0, Size: 1048576 },
              },
            }),
          )
        } catch (e) {
          done(e)
        }
        return
      }
      const inner = doc?.Data && typeof doc.Data === "object" ? doc.Data : null
      if (!inner || inner.CustomData !== reqId) return
      const payload = inner.Data && typeof inner.Data === "object" ? inner.Data : {}
      if (typeof payload.Error === "string" && payload.Error) {
        done(new Error(payload.Error))
        return
      }
      const bytes = payload.Data instanceof Uint8Array ? payload.Data : new Uint8Array(0)
      chunks.push({
        bytes,
        offset: Number(payload.Offset ?? 0),
        length: Number(payload.Length ?? bytes.length),
      })
      if (payload.IsLast === true) {
        chunks.sort((x, y) => x.offset - y.offset)
        const total = chunks.reduce((s, c) => Math.max(s, c.offset + c.length), 0)
        const buf = new Uint8Array(total)
        for (const c of chunks) buf.set(c.bytes.subarray(0, c.length), c.offset)
        done(null, new TextDecoder().decode(buf))
      }
    }
    ws.onerror = () => done(new Error("文件通道连接失败"))
    ws.onclose = () => done(new Error("文件通道被关闭"))
  })
}

async function readKey(ed, token, log) {
  const inst = await pickInstance(ed, token)
  log?.(`LightVela (${ed.label}): reading ${inst.name || inst.instance_id} (${inst.status || "?"})`)
  // 首选云存储文件通道；通道本身报错才回退 debug/exec。文件读到了但里面没有
  // key 是确定性结论，不回退、直接报清楚。
  let fileText = null
  // 文件通道偶发抖动（实例偶发拒绝/超时）——多试几次，别一次抖动就掉到
  // 已经废弃的 debug/exec 上去。
  for (let attempt = 1; attempt <= 3 && fileText === null; attempt++) {
    try {
      fileText = await readEnvViaFileChannel(ed, token, inst)
    } catch (e) {
      log?.(`LightVela (${ed.label}): file channel attempt ${attempt} failed (${e.message})`)
      if (attempt < 3) await sleep(800)
    }
  }
  if (fileText === null) log?.(`LightVela (${ed.label}): file channel unavailable; falling back to debug/exec`)
  if (fileText !== null) {
    const env = parseEnvText(fileText)
    if (!env.key) {
      throw new Error("实例的 .env 里没有 CUSTOM_API_KEY —— 这个账号可能还没配好模型")
    }
    return {
      key: env.key,
      baseURL: env.base || ed.tokenBase,
      instanceId: inst.instance_id,
      instanceName: inst.name || inst.instance_id,
    }
  }
  const out = await call(ed, `/v1/instances/${encodeURIComponent(inst.instance_id)}/debug/exec`, {
    method: "POST",
    token,
    body: { command: READ_ENV },
    signal: AbortSignal.timeout(15_000),
  })
  const text = String(out?.data?.output ?? out?.output ?? "")
  if (text.includes("NO_ENV")) {
    throw new Error("这个实例里还没有 .env（实例可能刚创建、还没初始化完），过一会儿再试")
  }
  const key = trim(/^KEY=(.*)$/m.exec(text)?.[1])
  const base = trim(/^BASE=(.*)$/m.exec(text)?.[1])
  if (!key) {
    throw new Error("实例的 .env 里没有 CUSTOM_API_KEY —— 这个账号可能还没配好模型")
  }
  return {
    key,
    baseURL: base || ed.tokenBase,
    instanceId: inst.instance_id,
    instanceName: inst.name || inst.instance_id,
  }
}

// 用 key 读一次模型列表：既拿到真名单，也顺带确认这把 key 现在能用。
async function listModels(key, baseURL) {
  const res = await fetch(`${baseURL.replace(/\/+$/, "")}/models`, {
    headers: { Authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(20_000),
  })
  const text = await res.text()
  if (!res.ok) {
    throw new Error(`这把 key 现在调不通（${res.status}）：${trim(text).slice(0, 160)}`)
  }
  let data = null
  try {
    data = JSON.parse(text)
  } catch {}
  const rows = Array.isArray(data?.data) ? data.data : []
  // 只留能按 OpenAI 协议调的：`ep-*` 那类 advanced_custom 没有可用的端点类型，
  // `llmgw-mock-chat` 是平台的假模型，列出来只会让人误选。
  const usable = rows.filter((m) => {
    if (!m || typeof m.id !== "string" || !m.id) return false
    if (/mock/i.test(m.id)) return false
    // advanced_custom（ep-*）这类是平台内部端点，owned_by 不是 openai
    if (m.owned_by && m.owned_by !== "openai") return false
    const types = m.supported_endpoint_types
    if (Array.isArray(types) && types.length && !types.includes("openai")) return false
    return true
  })
  return usable.map((m) => m.id)
}

// 账号的套餐与积分：magpie 的用量卡片就用这里的数据（读 LightVela 服务端
// /v1/passes，不碰本地账本）。卡片遵循社区好插件的契约：windows[] 每项
// {name, used(0-100), amount, limit, unit, display, resetsAt/span, aside}，
// 顶层 plan / until / renew。
const fmtNum = (n) => {
  const v = Number(n)
  return Number.isFinite(v) ? v.toLocaleString("en-US") : String(n ?? 0)
}

async function readUsage(ed, token) {
  const payload = await call(ed, "/v1/passes", { token })
  const passes = payload?.data?.passes ?? payload?.passes ?? []
  const p = Array.isArray(passes) ? passes.find((x) => x && x.status === "active") ?? passes[0] : null
  if (!p) return null

  const planTotal = Number(p.credit_total) || 0
  const planLeft = Number(p.credit_available) || 0
  const freeTotal = Number(p.free_credit_total) || 0
  const freeLeft = Number(p.free_credit_available) || 0
  const resetMs = (Number(p.credit_next_reset_time) || 0) * 1000
  const reset = resetMs > 0 ? { resetsAt: new Date(resetMs).toISOString(), span: 30 * 24 * 3600 } : {}

  // 一条进度条：magpie 会渲染成「剩余 / 总量 积分 · 剩余 X% · N 天后重置」。
  // amount=已用、limit=总量、unit=积分；组件条目 aside，合计条目为主条。
  const win = (name, used, total, opts = {}) => ({
    name,
    used: total > 0 ? (100 * Math.min(used, total)) / total : 0,
    amount: used,
    limit: total,
    unit: "积分",
    display: `${fmtNum(Math.max(0, total - used))} / ${fmtNum(total)}`,
    ...(opts.aside ? { aside: true } : {}),
    ...(opts.reset ? reset : {}),
  })

  const windows = []
  const planUsed = Math.max(0, planTotal - planLeft)
  const freeUsed = Math.max(0, freeTotal - freeLeft)
  if (planTotal > 0 && freeTotal > 0) {
    // 跟 WorkBuddy 一样：套餐积分 + 额外积分（并排小条）+ 积分合计（主条）。
    windows.push(win(t("usage.creditsPlan"), planUsed, planTotal, { aside: true, reset: true }))
    windows.push(win(t("usage.creditsExtra"), freeUsed, freeTotal, { aside: true }))
    windows.push(win(t("usage.creditsTotal"), planUsed + freeUsed, planTotal + freeTotal, { reset: true }))
  } else if (planTotal > 0 || freeTotal > 0) {
    windows.push(win(t("usage.creditsPlan"), planUsed + freeUsed, planTotal + freeTotal, { reset: resetMs > 0 }))
  }

  // 邀请奖励（只读）：已邀请人数 / 到账积分 / 待领取。
  const ref = await readReferral(ed, token)
  if (ref && (ref.successful > 0 || ref.granted > 0 || ref.pending > 0)) {
    windows.push({
      name: t("usage.invite"),
      display:
        t("usage.inviteLine", { n: ref.successful, c: fmtNum(ref.granted) }) +
        (ref.pending > 0 ? t("usage.invitePending", { p: fmtNum(ref.pending) }) : ""),
      aside: true,
    })
  }

  return {
    plan: p.bundle_name || "LightVela",
    windows,
    ...(p.expired_time ? { until: p.expired_time } : {}),
    renew: p.auto_renew_flag === "auto_renew" ? "auto" : "off",
  }
}

// 邀请/推荐统计（只读）。失败就当没有，不影响余额卡片。
async function readReferral(ed, token) {
  try {
    const got = await call(ed, "/v1/referrals/me/stats", { token })
    const d = got?.data ?? got ?? {}
    return {
      successful: Number(d.successful_referrals) || 0,
      granted: Number(d.granted_credits) || 0,
      pending: Number(d.pending_rewards) || 0,
      rewards: Number(d.granted_rewards) || 0,
    }
  } catch {
    return null
  }
}

// 平台按 Asia/Shanghai 划分“当天”。给 magpie 一个下次可再打卡的时机（次日 0 点）。
function nextShanghaiMidnight() {
  const sh = new Date(Date.now() + 8 * 3600_000)
  const next = Date.UTC(sh.getUTCFullYear(), sh.getUTCMonth(), sh.getUTCDate() + 1)
  return new Date(next - 8 * 3600_000).toISOString()
}

// 当月的活跃日历：今天有没有算上、还差几天。
async function readActivity(ed, token) {
  const now = new Date()
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, "0")
  const lastDay = new Date(y, now.getMonth() + 1, 0).getDate()
  const today = `${y}-${m}-${String(now.getDate()).padStart(2, "0")}`
  const payload = await call(ed, `/v1/users/me/activity?start=${y}-${m}-01&end=${y}-${m}-${lastDay}`, { token })
  const data = payload?.data ?? {}
  const days = Array.isArray(data.days) ? data.days : []
  const hit = days.find((x) => x && x.date === today)
  return {
    activeDays: Number(data.active_days) || 0,
    requiredDays: Number(data.required_days) || 0,
    todayActive: !!hit?.active,
    today,
  }
}

// 续期奖励：eligible 才领，领不到就把原因带回来（不抛错）。
async function claimRenewal(ed, token) {
  const got = await call(ed, "/v1/passes/active-renewal/eligibility", { token })
  const d = got?.data ?? {}
  if (!d.eligible) {
    return { claimed: false, reason: d.reason || "", activeDays: d.active_days, requiredDays: d.required_days, reward: d.reward }
  }
  if (d.claim_status && d.claim_status !== "unclaimed") {
    return { claimed: false, reason: `already_${d.claim_status}` }
  }
  const res = await call(ed, "/v1/passes/active-renewal/claim", { method: "POST", token, body: {} })
  return { claimed: true, reward: d.reward, data: res?.data ?? res }
}

// 一天的活跃 = 当天有过一次模型调用。发一条最短的消息把它点着，
// 成本在 20 token 上下（1 积分 ≈ 10000 token）。
async function sendPing(key, baseURL) {
  const base = (baseURL || EDITIONS.intl.tokenBase).replace(/\/+$/, "")
  const res = await fetch(`${base}/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "1" }], max_tokens: 1 }),
    signal: AbortSignal.timeout(90_000),
  })
  if (!res.ok) {
    const body = await res.text().catch(() => "")
    throw new Error(`打卡请求失败（${res.status}）：${trim(body).slice(0, 160)}`)
  }
  await res.text().catch(() => "")
  return true
}

// ------------------------------------------------------------------ sign-in pages

function pageCn() {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>登录 LightVela 国内版</title>
<style>
  :root{--bg:#0f1115;--card:#171a21;--line:#262b36;--text:#e6e8ee;--dim:#8b93a5;--accent:#3b82f6;--ok:#22c55e;--bad:#ef4444}
  *{box-sizing:border-box}
  body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:var(--bg);color:var(--text);font:14px/1.6 -apple-system,"Segoe UI","Microsoft YaHei",system-ui,sans-serif}
  .card{width:380px;background:var(--card);border:1px solid var(--line);border-radius:14px;padding:28px 26px 24px}
  h1{margin:0 0 6px;font-size:18px;font-weight:600;letter-spacing:.2px}
  p.sub{margin:0 0 22px;color:var(--dim);font-size:12.5px}
  label{display:block;font-size:12px;color:var(--dim);margin:0 0 6px}
  input{width:100%;padding:10px 12px;background:#0d1017;border:1px solid var(--line);border-radius:9px;color:var(--text);font-size:14px;outline:none;transition:border-color .15s}
  input:focus{border-color:var(--accent)}
  .row{display:flex;gap:8px}
  .row input{flex:1}
  button{padding:10px 14px;border:1px solid var(--line);border-radius:9px;background:#1e2330;color:var(--text);font-size:13px;cursor:pointer;white-space:nowrap;transition:background .15s}
  button:hover:not(:disabled){background:#252c3b}
  button:disabled{opacity:.45;cursor:default}
  button.primary{width:100%;margin-top:18px;background:var(--accent);border-color:var(--accent);color:#fff;font-weight:600}
  button.primary:hover:not(:disabled){background:#2f74e8}
  .msg{margin-top:14px;font-size:12.5px;min-height:18px}
  .msg.bad{color:var(--bad)}
  .msg.ok{color:var(--ok)}
  .hint{margin-top:20px;padding-top:16px;border-top:1px solid var(--line);color:var(--dim);font-size:11.5px;line-height:1.65}
  .done{text-align:center;padding:10px 0}
  .done .tick{font-size:34px;line-height:1;color:var(--ok)}
  .done h2{margin:14px 0 6px;font-size:16px}
  .done p{margin:0;color:var(--dim);font-size:12.5px}
</style></head>
<body>
<div class="card" id="card">
  <h1>登录 LightVela 国内版</h1>
  <p class="sub">国内版（lightvela.com）· 用手机号收验证码</p>
  <label for="phone">手机号</label>
  <input id="phone" inputmode="numeric" autocomplete="tel" placeholder="11 位手机号" maxlength="11" autofocus>
  <div style="height:12px"></div>
  <label for="code">短信验证码</label>
  <div class="row">
    <input id="code" inputmode="numeric" autocomplete="one-time-code" placeholder="验证码" maxlength="8">
    <button id="send">发送</button>
  </div>
  <button class="primary" id="go">登录并读取 API key</button>
  <div class="msg" id="msg"></div>
  <div class="hint">
    登录只为了读你自己账号里那个实例的 <code>CUSTOM_API_KEY</code> 与套餐积分。
    凭证不会离开这台电脑，也不会写进日志。
  </div>
</div>
<script>
const $ = (id) => document.getElementById(id)
const msg = $("msg")
let left = 0, timer = null

function say(text, kind) {
  msg.textContent = text || ""
  msg.className = "msg" + (kind ? " " + kind : "")
}
function tick() {
  if (left <= 0) { $("send").disabled = false; $("send").textContent = "发送"; clearInterval(timer); return }
  $("send").disabled = true
  $("send").textContent = left + "s"
  left--
}
async function post(path, body) {
  const r = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })
  const data = await r.json().catch(() => ({}))
  if (!r.ok || data.ok === false) throw new Error(data.error || "请求失败")
  return data
}
$("send").onclick = async () => {
  const phone = $("phone").value.trim()
  if (!/^1[3-9]\\d{9}$/.test(phone)) return say("请输入正确的 11 位手机号", "bad")
  $("send").disabled = true
  say("正在发送…")
  try {
    const d = await post("/api/send", { phone })
    left = Math.max(1, d.cooldown || 60)
    tick(); timer = setInterval(tick, 1000)
    say("验证码已发送，注意查收短信", "ok")
    $("code").focus()
  } catch (e) {
    $("send").disabled = false
    say(e.message, "bad")
  }
}
$("go").onclick = async () => {
  const phone = $("phone").value.trim(), code = $("code").value.trim()
  if (!/^1[3-9]\\d{9}$/.test(phone)) return say("请输入正确的 11 位手机号", "bad")
  if (!/^\\d{4,8}$/.test(code)) return say("请输入短信里的验证码", "bad")
  $("go").disabled = true
  say("登录中，正在读实例配置…")
  try {
    const d = await post("/api/verify", { phone, code })
    $("card").innerHTML = '<div class="done"><div class="tick">✓</div><h2>已登录</h2><p>' +
      (d.account ? "账号：" + d.account + "<br>" : "") +
      (d.instance ? "实例：" + d.instance + "<br>" : "") +
      (d.models ? "模型：" + d.models + "<br>" : "") +
      "可以关掉这个页面了</p></div>"
  } catch (e) {
    $("go").disabled = false
    say(e.message, "bad")
  }
}
</script>
</body></html>`
}

function pageIntl() {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>登录 LightVela 国际版</title>
<style>
  :root{--bg:#0f1115;--card:#171a21;--line:#262b36;--text:#e6e8ee;--dim:#8b93a5;--accent:#3b82f6;--ok:#22c55e;--bad:#ef4444}
  *{box-sizing:border-box}
  body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:var(--bg);color:var(--text);font:14px/1.6 -apple-system,"Segoe UI","Microsoft YaHei",system-ui,sans-serif}
  .card{width:400px;background:var(--card);border:1px solid var(--line);border-radius:14px;padding:28px 26px 24px}
  h1{margin:0 0 6px;font-size:18px;font-weight:600;letter-spacing:.2px}
  p.sub{margin:0 0 16px;color:var(--dim);font-size:12.5px}
  ol.steps{margin:0 0 20px;padding-left:20px;color:var(--dim);font-size:12.5px;line-height:1.75}
  ol.steps b{color:var(--text);font-weight:600}
  label{display:block;font-size:12px;color:var(--dim);margin:0 0 6px}
  textarea{width:100%;padding:10px 12px;background:#0d1017;border:1px solid var(--line);border-radius:9px;color:var(--text);font-size:13px;outline:none;resize:vertical;min-height:64px;font-family:ui-monospace,Menlo,Consolas,monospace;transition:border-color .15s}
  textarea:focus{border-color:var(--accent)}
  button{padding:10px 14px;border:1px solid var(--line);border-radius:9px;background:#1e2330;color:var(--text);font-size:13px;cursor:pointer;white-space:nowrap;transition:background .15s}
  button:hover:not(:disabled){background:#252c3b}
  button:disabled{opacity:.45;cursor:default}
  button.primary{width:100%;margin-top:18px;background:var(--accent);border-color:var(--accent);color:#fff;font-weight:600}
  button.primary:hover:not(:disabled){background:#2f74e8}
  .msg{margin-top:14px;font-size:12.5px;min-height:18px}
  .msg.bad{color:var(--bad)}
  .msg.ok{color:var(--ok)}
  .hint{margin-top:20px;padding-top:16px;border-top:1px solid var(--line);color:var(--dim);font-size:11.5px;line-height:1.65}
  .done{text-align:center;padding:10px 0}
  .done .tick{font-size:34px;line-height:1;color:var(--ok)}
  .done h2{margin:14px 0 6px;font-size:16px}
  .done p{margin:0;color:var(--dim);font-size:12.5px}
</style></head>
<body>
<div class="card" id="card">
  <h1>登录 LightVela 国际版</h1>
  <p class="sub">国际版（lightvela.ai）只有 Google 登录、没有短信验证码，按下面三步把会话 token 粘进来即可。</p>
  <ol class="steps">
    <li>打开 <b>lightvela.ai</b>，用 Google 账号登录（已登录可跳过）。</li>
    <li>按 <b>F12</b> 打开开发者工具 → <b>应用（Application）</b> → 左侧 <b>Cookie</b> → 点 <b>https://api.lightvela.ai</b>。</li>
    <li>找到 <b>lc_session</b> 那一行，双击它的值复制，粘到下面。</li>
  </ol>
  <label for="token">lc_session</label>
  <textarea id="token" placeholder="把 lc_session 的值粘到这里" autofocus></textarea>
  <button class="primary" id="go">登录并读取 API key</button>
  <div class="msg" id="msg"></div>
  <div class="hint">
    登录只为了读你自己账号里那个实例的 <code>CUSTOM_API_KEY</code> 与套餐积分。
    凭证不会离开这台电脑，也不会写进日志。token 过期了重新粘一次即可。
  </div>
</div>
<script>
const $ = (id) => document.getElementById(id)
const msg = $("msg")
function say(text, kind) {
  msg.textContent = text || ""
  msg.className = "msg" + (kind ? " " + kind : "")
}
async function post(path, body) {
  const r = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })
  const data = await r.json().catch(() => ({}))
  if (!r.ok || data.ok === false) throw new Error(data.error || "请求失败")
  return data
}
$("go").onclick = async () => {
  const token = $("token").value.trim()
  if (token.length < 10) return say("先把 lc_session 的值粘进来", "bad")
  $("go").disabled = true
  say("登录中，正在读实例配置…")
  try {
    const d = await post("/api/token", { token })
    $("card").innerHTML = '<div class="done"><div class="tick">✓</div><h2>已登录</h2><p>' +
      (d.account ? "账号：" + d.account + "<br>" : "") +
      (d.instance ? "实例：" + d.instance + "<br>" : "") +
      (d.models ? "模型：" + d.models + "<br>" : "") +
      "可以关掉这个页面了</p></div>"
  } catch (e) {
    $("go").disabled = false
    say(e.message, "bad")
  }
}
</script>
</body></html>`
}

// ---------------------------------------------------------- 浏览器登录（CDP）
// 在跑本插件这台机器上起一个独立的 Chrome/Edge/Chromium（独立 profile，不碰日常
// 浏览器），打开 LightVela 登录页；用户在窗口里正常登录（Google / GitHub / 手机
// 验证码都行），插件通过 Chrome DevTools 协议轮询 localStorage 里的会话 token，
// 拿到后自动读实例 key、验模型——全程不用复制任何 cookie。
//
// 服务器 / 纯 headless 环境没有可交互的浏览器，这条走不通，会直接说明原因并让
// 你改用「粘贴会话 token」。环境变量：LIGHTVELA_BROWSER（浏览器路径）、
// LIGHTVELA_PROFILE（profile 根目录）。

function browserProfileRoot() {
  if (process.env.LIGHTVELA_PROFILE) return process.env.LIGHTVELA_PROFILE
  const base =
    process.env.XDG_CONFIG_HOME ||
    (process.platform === "win32" && process.env.APPDATA) ||
    join(process.env.HOME || tmpdir(), ".config")
  return join(base, "magpie", "lightvela-browser")
}

function findBrowser() {
  if (process.env.LIGHTVELA_BROWSER && existsSync(process.env.LIGHTVELA_BROWSER)) return process.env.LIGHTVELA_BROWSER
  const home = process.env.HOME || ""
  const candidates =
    process.platform === "darwin"
      ? [
          "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
          "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
          "/Applications/Chromium.app/Contents/MacOS/Chromium",
          "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
          join(home, "Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
        ]
      : process.platform === "win32"
        ? [
            join(process.env.PROGRAMFILES || "", "Google/Chrome/Application/chrome.exe"),
            join(process.env["PROGRAMFILES(X86)"] || "", "Google/Chrome/Application/chrome.exe"),
            join(process.env.LOCALAPPDATA || "", "Google/Chrome/Application/chrome.exe"),
            join(process.env.PROGRAMFILES || "", "Microsoft/Edge/Application/msedge.exe"),
          ]
        : [
            "/usr/bin/google-chrome",
            "/usr/bin/google-chrome-stable",
            "/usr/bin/chromium",
            "/usr/bin/chromium-browser",
            "/snap/bin/chromium",
            "/usr/bin/microsoft-edge",
          ]
  return candidates.find((p) => p && existsSync(p)) || ""
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createNetServer()
    srv.on("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port
      srv.close(() => resolve(port))
    })
  })
}

// 一条 CDP websocket 连接，能发命令、收结果。
function cdpClient(wsUrl, WebSocketImpl = globalThis.WebSocket) {
  return new Promise((resolve, reject) => {
    let ws
    try {
      ws = new WebSocketImpl(wsUrl)
    } catch (e) {
      reject(e)
      return
    }
    let seq = 0
    const pending = new Map()
    const guard = setTimeout(() => {
      try {
        ws.close()
      } catch {}
      reject(new Error("浏览器调试连接超时"))
    }, 6000)
    ws.onopen = () => {
      clearTimeout(guard)
      resolve({
        send(method, params = {}, ms = 6000) {
          return new Promise((res, rej) => {
            const id = ++seq
            pending.set(id, { res, rej })
            try {
              ws.send(JSON.stringify({ id, method, params }))
            } catch (e) {
              pending.delete(id)
              rej(e)
              return
            }
            setTimeout(() => {
              if (pending.has(id)) {
                pending.delete(id)
                rej(new Error(`浏览器调试调用超时：${method}`))
              }
            }, ms)
          })
        },
        close() {
          try {
            ws.close()
          } catch {}
        },
      })
    }
    ws.onerror = () => {
      clearTimeout(guard)
      reject(new Error("浏览器调试连接失败"))
    }
    ws.onmessage = (ev) => {
      let m
      try {
        m = JSON.parse(String(ev.data))
      } catch {
        return
      }
      if (m.id && pending.has(m.id)) {
        const { res, rej } = pending.get(m.id)
        pending.delete(m.id)
        if (m.error) rej(new Error(m.error.message || "浏览器调试错误"))
        else res(m.result)
      }
    }
  })
}

async function cdpPageTarget(port, originPrefix) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1500) })
    if (!res.ok) return null
    const list = await res.json()
    return (
      list.find(
        (t) =>
          t?.type === "page" &&
          typeof t.url === "string" &&
          t.url.startsWith(originPrefix) &&
          t.webSocketDebuggerUrl,
      ) ?? null
    )
  } catch {
    return null
  }
}

// 轮询：先 localStorage 的 token，再兜底 lc_session cookie。
async function harvestBrowserToken(port, originPrefix, { deadline, isActive }) {
  let client = null
  while (Date.now() < deadline && isActive()) {
    if (!client) {
      const target = await cdpPageTarget(port, originPrefix)
      if (target?.webSocketDebuggerUrl) client = await cdpClient(target.webSocketDebuggerUrl).catch(() => null)
    }
    if (client) {
      try {
        const r = await client.send("Runtime.evaluate", {
          expression: `localStorage.getItem(${JSON.stringify(TOKEN_STORAGE_KEY)})`,
          returnByValue: true,
        })
        const v = r?.result?.value
        if (typeof v === "string" && v.trim()) {
          client.close()
          return v.trim()
        }
        const ck = await client.send("Storage.getCookies", {})
        const hit = (ck?.cookies ?? []).find(
          (c) => c.name === "lc_session" && /(^|\.)lightvela\.(ai|com)$/.test(c.domain || ""),
        )
        if (hit?.value) {
          client.close()
          return hit.value
        }
      } catch {
        try {
          client.close()
        } catch {}
        client = null
      }
    }
    await sleep(1000)
  }
  if (client) client.close()
  return ""
}

async function browserSignIn(ed, log) {
  const allowHeadless = process.env.LIGHTVELA_BROWSER_ALLOW_HEADLESS === "1"
  if (process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY && !allowHeadless) {
    throw new Error(t("browser.headless"))
  }
  const browser = findBrowser()
  if (!browser) {
    throw new Error(t("browser.notFound"))
  }
  const site = BROWSER_SITE[ed.id] ?? BROWSER_SITE.intl
  const originPrefix = new URL(site).origin + "/"
  const profile = join(browserProfileRoot(), ed.id)
  try {
    mkdirSync(profile, { recursive: true, mode: 0o700 })
    chmodSync(profile, 0o700)
  } catch {}
  const port = await freePort()
  const args = [
    `--user-data-dir=${profile}`,
    `--remote-debugging-port=${port}`,
    "--remote-debugging-address=127.0.0.1",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-sync",
    "--disable-background-mode",
    ...(allowHeadless ? ["--headless=new", "--disable-gpu"] : []),
    ...(typeof process.getuid === "function" && process.getuid() === 0 ? ["--no-sandbox"] : []),
    site,
  ]
  let child
  try {
    child = spawn(browser, args, { stdio: "ignore" })
  } catch (e) {
    throw new Error(t("browser.spawnFail", { e: e.message }))
  }
  let spawnError = ""
  let exited = false
  child.once("error", (e) => {
    spawnError = String(e?.message ?? e)
    exited = true
  })
  child.once("exit", () => {
    exited = true
  })
  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    try {
      child.kill("SIGTERM")
    } catch {}
    setTimeout(() => {
      try {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
      } catch {}
    }, 1500).unref?.()
  }
  const deadline = Date.now() + SIGN_IN_TIMEOUT
  const safety = setTimeout(close, SIGN_IN_TIMEOUT + 5000)
  safety.unref?.()
  log?.(`LightVela (${ed.label}): opened browser ${browser}`)
  return {
    url: "",
    instructions: t("browser.instructions", { site: ed.site.replace("https://", "") }),
    method: "auto",
    opened: true,
    async callback() {
      try {
        const token = await harvestBrowserToken(port, originPrefix, { deadline, isActive: () => !closed && !exited })
        if (spawnError) return { type: "failed", error: t("browser.spawnFail", { e: spawnError }) }
        if (!token) return { type: "failed", error: t("browser.timeout") }
        return authResult(ed, await resolveToken(ed, token, log))
      } catch (e) {
        return { type: "failed", error: e.message }
      } finally {
        clearTimeout(safety)
        close()
      }
    },
  }
}

// ---------------------------------------------------------------- sign-in server

// 起一个只监听 127.0.0.1 的小服务：登录页在这儿，平台接口由它代转，
// 登录成功后它自己把结果交回 authorize 的 callback。
// 国内版页面走短信（/api/send + /api/verify），国际版页面收 token（/api/token）。
function signInServer(ed, log) {
  return new Promise((resolve, reject) => {
    let settled = false
    let settle
    const done = new Promise((r) => (settle = r))
    const finish = (result) => {
      if (settled) return
      settled = true
      settle(result)
    }
    const server = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1")
      const json = (code, body) => {
        res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" })
        res.end(JSON.stringify(body))
      }
      const readBody = () =>
        new Promise((r) => {
          let raw = ""
          req.on("data", (c) => (raw += c))
          req.on("end", () => {
            try {
              r(JSON.parse(raw || "{}"))
            } catch {
              r({})
            }
          })
        })

      if (url.pathname === "/" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" })
        return res.end(ed.id === "cn" ? pageCn() : pageIntl())
      }
      if (ed.id === "cn" && url.pathname === "/api/send" && req.method === "POST") {
        const { phone } = await readBody()
        const p = trim(phone)
        if (!/^1[3-9]\d{9}$/.test(p)) return json(400, { ok: false, error: "手机号格式不对" })
        try {
          const out = await call(ed, "/auth/sms/send", { method: "POST", body: { phone: p } })
          return json(200, { ok: true, cooldown: Number(out?.cooldownSeconds ?? out?.cooldown_seconds ?? 60) || 60 })
        } catch (e) {
          return json(400, { ok: false, error: e.message })
        }
      }
      if (ed.id === "cn" && url.pathname === "/api/verify" && req.method === "POST") {
        const { phone, code } = await readBody()
        const p = trim(phone)
        const c = trim(code)
        try {
          const payload = await call(ed, "/auth/sms/verify", { method: "POST", body: { phone: p, code: c } })
          const token = tokenOf(payload)
          if (!token) throw new Error("登录成功，但没拿到会话 token")
          const r = await resolveToken(ed, token, log)
          finish(authResult(ed, r))
          return json(200, {
            ok: true,
            account: r.account,
            instance: r.got.instanceName,
            models: r.ids.map(nameOf).join("、"),
          })
        } catch (e) {
          return json(400, { ok: false, error: e.message })
        }
      }
      if (ed.id === "intl" && url.pathname === "/api/token" && req.method === "POST") {
        const { token } = await readBody()
        try {
          const r = await resolveToken(ed, token, log)
          finish(authResult(ed, r))
          return json(200, {
            ok: true,
            account: r.account,
            instance: r.got.instanceName,
            models: r.ids.map(nameOf).join("、"),
          })
        } catch (e) {
          return json(400, { ok: false, error: e.message })
        }
      }
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" })
      res.end("not found")
    })

    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port
      const timer = setTimeout(() => {
        finish({ type: "failed", error: "登录超时了（5 分钟），再点一次重新开始" })
      }, SIGN_IN_TIMEOUT)
      done.then(() => {
        clearTimeout(timer)
        setTimeout(() => server.close(), 3_000).unref?.()
      })
      resolve({
        url: `http://127.0.0.1:${port}/`,
        instructions:
          ed.id === "cn"
            ? "在打开的页面里输入手机号和短信验证码；登录成功后它会自己关掉。"
            : "在打开的页面里按说明粘贴 lc_session；登录成功后它会自己关掉。",
        method: "auto",
        async callback() {
          return await done
        },
      })
    })
  })
}

// 粘 token 登录的共用逻辑（两个版本同一套）：验 token → 读实例 key →
// 用真 key 试一次模型列表。key 现在就不能用的话当场说清楚，
// 不要等 magpie 配好了才发现。
// 凭一张会话 token 判断属于国内版还是国际版（哪个 /auth/session 通过就算哪个）。
async function detectEdition(token) {
  const errs = []
  for (const ed of [EDITIONS.intl, EDITIONS.cn]) {
    try {
      const p = await call(ed, "/auth/session", { token })
      if (p) return ed
    } catch (e) {
      errs.push(e)
    }
  }
  // 两次都失败：若有网络/代理错误（无 status），直接报出来，不误导成“token 无效”。
  const net = errs.find((e) => !e || typeof e.status !== "number")
  if (net) throw new Error(t("detect.network", { e: net.message || net }))
  return null
}

async function resolveToken(ed, token, log) {
  const clean = cleanToken(token)
  if (!clean) throw new Error(t("resolve.empty", { label: ed.label }))
  const got = await readKey(ed, clean, log)
  let ids
  try {
    ids = await listModels(got.key, got.baseURL)
  } catch (e) {
    log?.(`LightVela (${ed.label}): key check failed — ${e.message}`)
    throw new Error(t("resolve.keyFail", { e: e.message }))
  }
  let user = null
  try {
    user = userOf(await call(ed, "/auth/session", { token: clean }))
  } catch {}
  return {
    clean,
    got,
    ids,
    account: user?.name || user?.email || user?.phone || `LightVela ${ed.label}`,
  }
}

function authResult(ed, r) {
  return {
    type: "success",
    access: r.got.key,
    refresh: JSON.stringify({
      edition: ed.id,
      token: r.clean,
      instanceId: r.got.instanceId,
      baseURL: r.got.baseURL,
      models: r.ids,
    }),
    expires: 0,
    accountId: r.account,
  }
}

// 手动粘 token 的兜底路径：和页面里走的是同一套逻辑。
async function fromToken(ed, token, log) {
  return authResult(ed, await resolveToken(ed, token, log))
}

// exec 通道不可用时的登录路径：key 由用户直接给出，跳过读实例那一步；
// 其余校验照旧（key 必须真能拉到模型列表），token 仍用于额度和打卡。
async function resolveTokenWithKey(ed, token, key, log) {
  const clean = cleanToken(token)
  if (!clean) throw new Error(t("resolve.empty", { label: ed.label }))
  const apiKey = trim(key)
  if (!apiKey) throw new Error("请填入 API key（实例 .hermes/.env 里的 CUSTOM_API_KEY）")
  let ids
  try {
    ids = await listModels(apiKey, ed.tokenBase)
  } catch (e) {
    log?.(`LightVela (${ed.label}): pasted key check failed — ${e.message}`)
    throw new Error(t("resolve.keyFail", { e: e.message }))
  }
  if (!ids.length) throw new Error("这把 key 拉不到可用模型，确认一下是不是粘错了")
  let inst = null
  try {
    inst = await pickInstance(ed, clean)
  } catch {}
  let user = null
  try {
    user = userOf(await call(ed, "/auth/session", { token: clean }))
  } catch {}
  return {
    clean,
    got: {
      key: apiKey,
      baseURL: ed.tokenBase,
      instanceId: inst?.instance_id ?? "",
      instanceName: inst?.name ?? "",
    },
    ids,
    account: user?.name || user?.email || user?.phone || `LightVela ${ed.label}`,
  }
}

// ---------------------------------------------------------------------- plugin

function metaOf(auth) {
  try {
    const raw = auth?.refresh
    if (typeof raw === "string" && raw.trim().startsWith("{")) return JSON.parse(raw)
  } catch {}
  return {}
}

function modelEntry(m, baseURL) {
  const id = typeof m === "string" ? m : m.id
  const label = typeof m === "string" ? undefined : m.name
  const ctx = typeof m === "string" ? undefined : m.context
  return [
    id,
    {
      id,
      name: label || nameOf(id),
      provider: { npm: "@ai-sdk/openai-compatible", api: baseURL },
      limit: { context: ctx || 128000, output: 8192 },
      reasoning: true,
      tool_call: true,
      attachment: false,
      modalities: { input: ["text"], output: ["text"] },
    },
  ]
}

// magpie 的 oauth 方法只认 {url, callback} 这种「流程」对象，
// 结果必须由 callback() 交回去，不能直接返回 {type:"success"}。
function promptFlow(instructions, run) {
  return {
    url: "",
    instructions,
    method: "auto",
    async callback() {
      try {
        return await run()
      } catch (e) {
        return { type: "failed", error: e.message }
      }
    },
  }
}

export async function LightVelaAuthPlugin({ client, magpie } = {}, options = {}) {
  setLocale(options?.lang ?? process.env.LIGHTVELA_LANG ?? process.env.MAGPIE_LOCALE ?? process.env.LANG)
  const log = (message) => {
    try {
      client?.app?.log?.({ body: { service: "lightvela-auth", level: "info", message } })
    } catch {}
  }
  // 积分读一次缓存几分钟，Providers 页面反复刷时不去打平台接口。
  // 缓存必须按账号分开：key 用该账号自己的会话 token——共用一份缓存的话，
  // 先刷出来的账号会把名字和积分盖到其他账号的卡片上（v0.2.2 的 bug）。
  const usageCache = new Map()

  return {
    async config(cfg) {
      cfg.provider ??= {}
      const was = cfg.provider[PROVIDER] ?? {}
      const base = was.api || EDITIONS.intl.tokenBase
      cfg.provider[PROVIDER] = {
        name: "LightVela（国内+国际）",
        npm: "@ai-sdk/openai-compatible",
        api: base,
        ...was,
        models: {
          ...Object.fromEntries(SEED_MODELS.map((m) => modelEntry(m, base))),
          ...(was.models ?? {}),
        },
      }
    },

    provider: {
      id: PROVIDER,
      async models(provider, { auth } = {}) {
        const meta = metaOf(auth)
        const base = meta.baseURL || provider?.api || EDITIONS.intl.tokenBase
        if (auth?.access) {
          try {
            const ids = await listModels(auth.access, base)
            if (ids.length) return Object.fromEntries(ids.map((id) => modelEntry(id, base)))
          } catch (e) {
            log(`LightVela: model list failed — ${e.message}`)
          }
        }
        const known = Array.isArray(meta.models) ? meta.models : []
        if (known.length) return Object.fromEntries(known.map((id) => modelEntry(id, base)))
        return provider?.models ?? Object.fromEntries(SEED_MODELS.map((m) => modelEntry(m, base)))
      },
    },

    auth: {
      provider: PROVIDER,
      single: false,
      icon: ICON,
      methods: [
        // 一张口：粘贴会话 token，自动识别国内/国际。任意环境（含容器）可用。
        {
          type: "oauth",
          label: t("login.paste.label"),
          prompts: [{ type: "text", key: "token", message: t("login.paste.prompt") }],
          authorize: (inputs) =>
            promptFlow(t("login.paste.checking"), async () => {
              const clean = cleanToken(inputs?.token)
              if (!clean) throw new Error(t("login.paste.empty"))
              const ed = await detectEdition(clean)
              if (!ed) throw new Error(t("login.paste.invalid"))
              return authResult(ed, await resolveToken(ed, clean, log))
            }),
        },
        // 桌面：一键拉起浏览器登录，先选版本。
        {
          type: "oauth",
          label: t("login.browser.label"),
          prompts: [
            {
              type: "select",
              key: "edition",
              message: t("login.browser.edition"),
              options: [
                { value: "intl", label: t("login.browser.intl") },
                { value: "cn", label: t("login.browser.cn") },
              ],
            },
          ],
          authorize: (inputs) => browserSignIn(EDITIONS[inputs?.edition] ?? EDITIONS.intl, log),
        },
        // 国内版：服务端短信验证码，容器 / 服务器可用。
        {
          type: "oauth",
          label: t("login.sms.label"),
          prompts: [
            {
              type: "text",
              key: "phone",
              message: t("login.sms.phone"),
              validate: (v) => (/^1[3-9]\d{9}$/.test(trim(v)) ? undefined : t("login.sms.phoneInvalid")),
            },
          ],
          authorize: async (inputs) => {
            const phone = trim(inputs?.phone)
            if (!/^1[3-9]\d{9}$/.test(phone)) return { type: "failed", error: t("login.sms.badPhone") }
            try {
              await call(EDITIONS.cn, "/auth/sms/send", { method: "POST", body: { phone } })
            } catch (e) {
              return { type: "failed", error: t("login.sms.sendFail", { e: e.message }) }
            }
            return {
              url: "",
              instructions: t("login.sms.sent", { phone: phone.slice(0, 3) + "****" + phone.slice(-4) }),
              method: "code",
              async callback(code) {
                const c = trim(code)
                if (!/^\d{4,8}$/.test(c)) return { type: "failed", error: t("login.sms.needCode") }
                try {
                  const payload = await call(EDITIONS.cn, "/auth/sms/verify", { method: "POST", body: { phone, code: c } })
                  const token = tokenOf(payload)
                  if (!token) throw new Error(t("login.noToken"))
                  return authResult(EDITIONS.cn, await resolveToken(EDITIONS.cn, token, log))
                } catch (e) {
                  return { type: "failed", error: e.message }
                }
              },
            }
          },
        },
      ],
      // magpie 的每日打卡：当天没活跃就打一次点，顺手把到期的续期奖励领了。
      async checkin(getAuth) {
        const auth = await getAuth()
        const meta = metaOf(auth)
        if (!meta.token) {
          return { outcome: "ineligible", message: t("checkin.expired") }
        }
        const ed = edOf(meta)
        try {
          let before = await readActivity(ed, meta.token)
          let pinged = false
          if (!before.todayActive) {
            // 当天还没有模型调用：发一条最短的消息把它点着
            await sendPing(auth.access, meta.baseURL)
            pinged = true
            // 平台大约 8 秒后才把它记上，最多等 20 秒
            for (let i = 0; i < 5; i++) {
              await sleep(4000)
              const a = await readActivity(ed, meta.token).catch(() => null)
              if (a?.todayActive) {
                before = a
                break
              }
            }
          }
          let renewal = null
          try {
            renewal = await claimRenewal(ed, meta.token)
          } catch (e) {
            renewal = { claimed: false, reason: e.message }
          }
          const after = await readActivity(ed, meta.token).catch(() => before)
          const bits = []
          if (renewal?.claimed) bits.push(t("checkin.claimed"))
          if (pinged) bits.push(t("checkin.pinged"))
          bits.push(after.todayActive ? t("checkin.active") : t("checkin.pending"))
          if (after.requiredDays > 0) bits.push(t("checkin.progress", { a: after.activeDays, b: after.requiredDays }))
          if (renewal && !renewal.claimed && renewal.reason) bits.push(t("checkin.renewal", { r: renewal.reason }))
          // 按社区契约：只在实际领到奖励时算 claimed；已完成/已活跃算 done；
          // 仍不活跃算 inactive。
          const outcome = renewal?.claimed ? "claimed" : after.todayActive ? "done" : "inactive"
          return { outcome, message: bits.join(" · "), until: nextShanghaiMidnight() }
        } catch (e) {
          return { outcome: "failed", message: e?.message ?? String(e) }
        }
      },
      async loader(getAuth) {
        const auth = await getAuth()
        if (!auth?.access) return {}
        const meta = metaOf(auth)
        return {
          baseURL: meta.baseURL || edOf(meta).tokenBase,
          apiKey: auth.access,
        }
      },
      // magpie 的用量卡片：套餐名、积分余额、到期日。
      async usage(getAuth) {
        const auth = await getAuth()
        const meta = metaOf(auth)
        if (!auth?.access) return null
        if (!meta.token) return { plan: "LightVela", signIn: "kept" }
        const hit = usageCache.get(meta.token)
        if (hit && Date.now() - hit.at < USAGE_TTL) return hit.value
        const ed = edOf(meta)
        try {
          const got = await readUsage(ed, meta.token)
          if (!got) return { plan: "LightVela", signIn: "kept" }
          const out = { ...got, ...(auth.accountId ? { user: String(auth.accountId) } : {}), signIn: "kept" }
          usageCache.set(meta.token, { at: Date.now(), value: out })
          return out
        } catch (e) {
          if (e?.status === 401) {
            // 会话 token 过期了，但 key 还能用：只影响这张卡片和模型刷新，
            // 推理不受影响，所以不把账号标成掉线。
            return { plan: "LightVela", error: t("usage.expired"), signIn: "kept" }
          }
          return { plan: "LightVela", error: e.message, signIn: "kept" }
        }
      },
    },
  }
}

// for tests
export const _internal = {
  EDITIONS,
  edOf,
  call,
  tokenOf,
  userOf,
  readKey,
  readEnvViaFileChannel,
  parseEnvText,
  bsonEncode,
  bsonDecode,
  findBrowser,
  freePort,
  browserProfileRoot,
  harvestBrowserToken,
  browserSignIn,
  resolveToken,
  resolveTokenWithKey,
  authResult,
  pickInstance,
  listModels,
  readUsage,
  readActivity,
  readReferral,
  claimRenewal,
  pageCn,
  pageIntl,
  metaOf,
  modelEntry,
  nameOf,
  cleanToken,
  READ_ENV,
  PROVIDER,
  ICON,
}
