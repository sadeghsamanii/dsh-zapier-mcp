/**
 * dsh-mcp-studio — نیمهٔ Zapier.
 *
 * اتصال «Zapier MCP» به ایجنت، با همان معماری‌ای که برای گوگل داشتیم ولی این‌بار
 * برای بیش از ۱۰٬۰۰۰ اپ Zapier:
 *
 *   • OAuth 2.1 با Dynamic Client Registration و PKCE — کارفرما فقط یک‌بار وارد
 *     Zapier می‌شود و بقیهٔ کارها خودکار است.
 *   • توکن‌ها به‌عنوان «grant record» در سرویس credentials خود DSH ذخیره می‌شوند
 *     (هیچ توکنی در فایل پیکربندی نمی‌نشیند).
 *   • توکن دسترسی به‌صورت مرجع `ZAPIER_MCP_TOKEN` ذخیره و در هدر سرور MCP با
 *     قالب `${credential:ZAPIER_MCP_TOKEN}` ارجاع داده می‌شود؛ با هر تازه‌سازی،
 *     مرجع به‌روز می‌شود و کلاینت MCP خودش اتصال را تازه می‌کند.
 *   • فهرست اپ‌های قابل اتصال از دایرکتوری عمومی Zapier خوانده و کش می‌شود.
 */
import crypto from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = dirname(HERE)
const DATA_DIR = join(PLUGIN_ROOT, 'data')
const KEY_FILE = join(DATA_DIR, 'zapier.key')
const DOC_FILE = join(DATA_DIR, 'zapier.json')

const MCP_URL = 'https://mcp.zapier.com/api/v1/connect'
const OAUTH_AUTHORIZE = 'https://mcp.zapier.com/oauth/authorize'
const OAUTH_TOKEN = 'https://mcp.zapier.com/api/v1/oauth/token'
const OAUTH_REGISTER = 'https://mcp.zapier.com/api/v1/oauth/register'
const OAUTH_REVOKE = 'https://mcp.zapier.com/api/v1/oauth/revoke'
const OAUTH_USERINFO = 'https://mcp.zapier.com/api/v1/oauth/userinfo'

const CATALOG_URL = 'https://zapier.com/api/v4/apps'
const CATEGORIES_URL = 'https://zapier.com/api/v4/categories'

const CHANNEL = '/zapier-mcp/api'
const SERVER_NAME = 'zapier'
const NAMESPACE = 'mcp-manager'
const RECORD_KEY = 'mcp-studio/zapier-oauth'
const TOKEN_REF = 'ZAPIER_MCP_TOKEN'
const SCOPES = 'openid profile email'
const STATE_TTL_MS = 20 * 60 * 1000
const CATALOG_TTL_MS = 6 * 3600 * 1000
const CATEGORIES_TTL_MS = 24 * 3600 * 1000
const REFRESH_MARGIN_MS = 120 * 1000

/** خطای HTTP با پیام فارسی. */
export class ZapierError extends Error {
  constructor(status, message, detail) {
    super(message)
    this.status = status
    this.detail = detail
  }
}

// ── ذخیره‌سازی رمزنگاری‌شدهٔ فراداده ─────────────────────────────────────────

function ensureDirs() {
  if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 })
}

function masterKey() {
  ensureDirs()
  if (!existsSync(KEY_FILE)) {
    writeFileSync(KEY_FILE, crypto.randomBytes(32), { mode: 0o600 })
  }
  const key = readFileSync(KEY_FILE)
  if (key.length !== 32) throw new Error('کلید رمزنگاری Zapier معتبر نیست.')
  return key
}

function encryptJson(value) {
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', masterKey(), iv)
  const body = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()])
  return { v: 1, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: body.toString('base64') }
}

function decryptJson(blob) {
  const decipher = crypto.createDecipheriv('aes-256-gcm', masterKey(), Buffer.from(blob.iv, 'base64'))
  decipher.setAuthTag(Buffer.from(blob.tag, 'base64'))
  return JSON.parse(Buffer.concat([decipher.update(Buffer.from(blob.data, 'base64')), decipher.final()]).toString('utf8'))
}

const EMPTY_DOC = { version: 1, clients: {}, pending: {}, catalog: null, categories: null }

function loadDoc() {
  ensureDirs()
  if (!existsSync(DOC_FILE)) return { ...EMPTY_DOC, clients: {}, pending: {} }
  try {
    return { ...EMPTY_DOC, ...decryptJson(JSON.parse(readFileSync(DOC_FILE, 'utf8'))) }
  } catch {
    return { ...EMPTY_DOC, clients: {}, pending: {} }
  }
}

function saveDoc(doc) {
  ensureDirs()
  const clean = { ...doc }
  // pending‌های منقضی هر بار پاک می‌شوند تا فایل رشد نکند.
  const now = Date.now()
  clean.pending = Object.fromEntries(Object.entries(doc.pending || {}).filter(([, v]) => v.createdAt + STATE_TTL_MS > now))
  writeFileSync(DOC_FILE, JSON.stringify(encryptJson(clean)), { mode: 0o600 })
  return clean
}

// ── ساخت کارخواه Zapier ─────────────────────────────────────────────────────

export function createZapier(ctx) {
  const log = message => { try { ctx.logger?.info?.(`zapier: ${message}`) } catch {} }

  // ── grant record: توکن‌ها در سرویس credentials خود DSH ────────────────────
  async function readGrant() {
    const credentials = ctx.get?.('credentials')
    if (!credentials) return null
    try {
      const record = await credentials.readRecord(RECORD_KEY)
      return record?.kind === 'grant' ? record.payload : null
    } catch { return null }
  }

  async function writeGrant(payload) {
    const credentials = ctx.get?.('credentials')
    if (!credentials) throw new ZapierError(500, 'سرویس اعتبارنامه‌ها در این نصب فعال نیست.')
    await credentials.modifyRecord(RECORD_KEY, async () => ({ kind: 'grant', payload }))
    if (payload?.accessToken) {
      try { await credentials.set(TOKEN_REF, payload.accessToken) } catch (error) { log(`token ref write failed: ${error?.message || error}`) }
    }
    return payload
  }

  async function clearGrant() {
    const credentials = ctx.get?.('credentials')
    if (!credentials) return
    try { await credentials.deleteRecord(RECORD_KEY) } catch {}
    try { await credentials.unset(TOKEN_REF) } catch {}
  }

  // ── HTTP به Zapier (با پروکسی پروسهٔ DSH کار می‌کند) ─────────────────────
  async function zapierFetch(url, options = {}) {
    const headers = {
      'user-agent': 'Mozilla/5.0 (compatible; DSH-MCP-Studio/1.0; +https://dsh.local)',
      ...(options.headers || {}),
    }
    const response = await fetch(url, { ...options, headers, signal: AbortSignal.timeout(options.timeoutMs ?? 30000) })
    const text = await response.text()
    let json = null
    try { json = text === '' ? null : JSON.parse(text) } catch { json = null }
    return { status: response.status, ok: response.ok, json, text, headers: response.headers }
  }

  // ── PKCE و ثبت کارخواه ────────────────────────────────────────────────────
  function pkce() {
    const verifier = crypto.randomBytes(48).toString('base64url')
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url')
    return { verifier, challenge }
  }

  async function clientFor(redirectUri) {
    const doc = loadDoc()
    const cached = doc.clients?.[redirectUri]
    if (cached?.clientId) return { clientId: cached.clientId, doc }
    const result = await zapierFetch(OAUTH_REGISTER, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'DSH Connections',
        redirect_uris: [redirectUri],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
        scope: SCOPES,
      }),
    })
    if (!result.ok || !result.json?.client_id) {
      throw new ZapierError(502, 'ثبت کارخواه در Zapier ناموفق بود.', `HTTP ${result.status}`)
    }
    doc.clients = { ...(doc.clients || {}), [redirectUri]: { clientId: result.json.client_id, at: Date.now() } }
    saveDoc(doc)
    return { clientId: result.json.client_id, doc }
  }

  // ── وضعیت ─────────────────────────────────────────────────────────────────
  async function publicState(req) {
    const grant = await readGrant()
    const doc = loadDoc()
    const entry = configuredServers()?.[SERVER_NAME] ?? null
    const manager = ctx.get?.('mcpManager')
    let view = null
    try { view = manager?.list?.().find(row => row.name === SERVER_NAME) ?? null } catch {}
    return {
      connected: Boolean(grant?.accessToken || grant?.refreshToken),
      email: grant?.email ?? '',
      scopes: grant?.scope ?? '',
      expiresAt: grant?.expiresAt ?? null,
      connectedAt: grant?.connectedAt ?? null,
      clientRegistered: Boolean(doc.clients?.[redirectUriOf(req)]?.clientId),
      redirectUri: redirectUriOf(req),
      mcpUrl: MCP_URL,
      serverName: SERVER_NAME,
      entryEnabled: entry?.enabled === true,
      entryConfigured: entry !== null,
      status: view?.status ?? null,
      tools: [],
    }
  }

  function baseUrlOf(req) {
    const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim()
      || (req.socket?.encrypted ? 'https' : 'http')
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim()
    return `${proto}://${host}`
  }

  function redirectUriOf(req) {
    return `${baseUrlOf(req)}${CHANNEL}/callback`
  }

  // ── توکن معتبر ────────────────────────────────────────────────────────────
  /**
   * تمدید توکن با refresh_token.
   *
   * 🔴 چرا جدا و صادر شده؟ سرور MCP توکن را از اعتبارنامهٔ `ZAPIER_MCP_TOKEN`
   *    می‌خواند که `mcp-manager` آن را در زمان راه‌اندازی کش می‌کند. تمدیدِ
   *    فقط-در-زمان-درخواست، دیر انجام می‌شود و آن مسیر همچنان توکن کهنه را
   *    می‌فرستد (خطای ۴۰۱ «منقضی شده») در حالی که پنل سالم نشان می‌دهد.
   *    پس تایمر پس‌زمینه این تابع را دوره‌ای صدا می‌زند تا اعتبارنامه هرگز
   *    کهنه نشود.
   * @param {boolean} force - حتی وقتی توکن هنوز معتبر است، تمدید کن.
   */
  async function refreshGrant(force = false) {
    const grant = await readGrant()
    if (!grant || !grant.refreshToken) return null
    const fresh = grant.accessToken && grant.expiresAt && grant.expiresAt - Date.now() > REFRESH_MARGIN_MS
    if (fresh && !force) return grant.accessToken
    const result = await zapierFetch(OAUTH_TOKEN, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: grant.refreshToken,
        client_id: grant.clientId,
      }).toString(),
    })
    if (!result.ok || !result.json?.access_token) return null
    const next = {
      ...grant,
      accessToken: result.json.access_token,
      refreshToken: result.json.refresh_token || grant.refreshToken,
      expiresAt: Date.now() + Number(result.json.expires_in ?? 3600) * 1000,
    }
    await writeGrant(next)
    log('access token refreshed')
    return next.accessToken
  }

  /** توکن معتبر برای یک درخواست؛ در صورت لزوم تازه می‌کند. */
  async function accessToken() {
    const grant = await readGrant()
    if (!grant) throw new ZapierError(409, 'ابتدا حساب Zapier را وصل کنید.')
    const fresh = grant.accessToken && grant.expiresAt && grant.expiresAt - Date.now() > REFRESH_MARGIN_MS
    if (fresh) return grant.accessToken
    if (!grant.refreshToken) throw new ZapierError(409, 'توکن Zapier منقضی شده و امکان تازه‌سازی نیست؛ دوباره وصل کنید.')
    const renewed = await refreshGrant(true)
    if (!renewed) throw new ZapierError(409, 'تازه‌سازی دسترسی Zapier ناموفق بود؛ دوباره وصل کنید.')
    return renewed
  }

  // ── کارخواه MCP (JSON-RPC روی streamable HTTP) ────────────────────────────
  function parseRpc(text) {
    const trimmed = String(text || '').trim()
    if (trimmed === '') return null
    if (trimmed.startsWith('{')) {
      try { return JSON.parse(trimmed) } catch { return null }
    }
    for (const line of trimmed.split('\n')) {
      const value = line.startsWith('data:') ? line.slice(5).trim() : ''
      if (value === '' || value === '[DONE]') continue
      try {
        const parsed = JSON.parse(value)
        if (parsed && (parsed.result !== undefined || parsed.error !== undefined)) return parsed
      } catch {}
    }
    return null
  }

  let session = { id: null, at: 0 }

  async function rpc(method, params, { notification = false } = {}) {
    const token = await accessToken()
    const headers = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${token}`,
    }
    if (session.id) headers['mcp-session-id'] = session.id
    const body = notification
      ? { jsonrpc: '2.0', method, params }
      : { jsonrpc: '2.0', id: Math.floor(Math.random() * 1e9), method, params }
    const response = await zapierFetch(MCP_URL, { method: 'POST', headers, body: JSON.stringify(body), timeoutMs: 60000 })
    const sid = response.headers?.get?.('mcp-session-id')
    if (sid) session = { id: sid, at: Date.now() }
    if (notification) return null
    const parsed = parseRpc(response.text)
    if (!parsed) {
      if (response.status === 401 || response.status === 403) {
        session = { id: null, at: 0 }
        throw new ZapierError(401, 'دسترسی Zapier پذیرفته نشد؛ لطفاً دوباره وصل شوید.', `HTTP ${response.status}`)
      }
      throw new ZapierError(502, 'پاسخ سرور Zapier خوانده نشد.', `HTTP ${response.status}`)
    }
    if (parsed.error) {
      throw new ZapierError(502, parsed.error.message || 'خطای سرور Zapier.', JSON.stringify(parsed.error).slice(0, 300))
    }
    return parsed.result
  }

  async function ensureSession() {
    if (session.id && Date.now() - session.at < 10 * 60 * 1000) return
    session = { id: null, at: 0 }
    await rpc('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'dsh-mcp-studio', version: '1.0.0' },
    })
    await rpc('notifications/initialized', {}, { notification: true }).catch(() => {})
  }

  async function callTool(name, args) {
    await ensureSession()
    const result = await rpc('tools/call', { name, arguments: args || {} })
    return result
  }

  async function listTools() {
    await ensureSession()
    const result = await rpc('tools/list', {})
    return result?.tools ?? []
  }

  /** متن پاسخ یک ابزار MCP را به شیء تبدیل می‌کند (اگر JSON باشد). */
  function toolJson(result) {
    const text = (result?.content ?? []).filter(part => part.type === 'text').map(part => part.text).join('\n')
    if (text.trim() === '') return null
    try { return JSON.parse(text) } catch { return { raw: text } }
  }

  // ── ثبت سرور در mcp-manager ───────────────────────────────────────────────
  function configuredServers() {
    try {
      const descriptor = ctx.settings.describe().find(row => row.ns === NAMESPACE)
      if (descriptor === undefined) return null
      const value = descriptor.value ?? {}
      return value.servers !== null && typeof value.servers === 'object' ? value.servers : {}
    } catch { return null }
  }

  async function ensureEntry(enabled) {
    const servers = configuredServers()
    if (servers === null) return { ok: false, reason: 'ردیف mcp-manager فعال نیست.' }
    const desired = {
      transport: 'streamable-http',
      url: MCP_URL,
      headers: { authorization: `Bearer \${credential:${TOKEN_REF}}` },
      command: '',
      args: [],
      env: {},
      cwd: '',
      enabled,
      startupTimeoutMs: 30_000,
      reconnect: { enabled: true, initialDelayMs: 1000, maxDelayMs: 30_000, maxAttempts: 10 },
    }
    const existing = servers[SERVER_NAME]
    if (existing === undefined) {
      await ctx.settings.update(NAMESPACE, { servers: { [SERVER_NAME]: desired } })
      return { ok: true, created: true }
    }
    const patch = {}
    if (existing.url !== desired.url) patch.url = desired.url
    if (existing.transport !== 'streamable-http') patch.transport = 'streamable-http'
    if (existing.headers?.authorization !== desired.headers.authorization) patch.headers = desired.headers
    if (existing.enabled !== enabled) patch.enabled = enabled
    if (Object.keys(patch).length === 0) return { ok: true, changed: false }
    await ctx.settings.update(NAMESPACE, { servers: { [SERVER_NAME]: { ...existing, ...patch } } })
    return { ok: true, changed: true }
  }

  // ── فهرست اپ‌های Zapier (دایرکتوری عمومی) ─────────────────────────────────
  function normalizeApp(app) {
    return {
      id: app.id,
      slug: app.slug,
      name: app.name,
      description: app.description ?? '',
      image: app.image ?? app.images?.url_64x64 ?? '',
      color: app.primary_color ?? '',
      categories: (app.categories ?? []).map(category => category.slug),
      popularity: app.popularity ?? null,
      premium: app.is_premium === true,
      beta: app.is_beta === true,
      url: app.app_profile_url ? `https://zapier.com${app.app_profile_url}` : `https://zapier.com/apps/${app.slug}/integrations`,
    }
  }

  async function catalog({ force = false, pages = 3 } = {}) {
    const doc = loadDoc()
    const fresh = doc.catalog && Date.now() - doc.catalog.at < CATALOG_TTL_MS && !force
    if (fresh && (doc.catalog.apps?.length ?? 0) >= pages * 100) return doc.catalog
    const apps = []
    for (let page = 0; page < pages; page += 1) {
      const result = await zapierFetch(`${CATALOG_URL}?limit=100&ordering=-popularity&offset=${page * 100}`)
      if (!result.ok || !Array.isArray(result.json?.results)) break
      apps.push(...result.json.results.map(normalizeApp))
    }
    const next = { at: Date.now(), total: 10_697, apps: apps.length > 0 ? apps : (doc.catalog?.apps ?? []) }
    doc.catalog = next
    saveDoc(doc)
    return next
  }

  async function categories({ force = false } = {}) {
    const doc = loadDoc()
    if (!force && doc.categories && Date.now() - doc.categories.at < CATEGORIES_TTL_MS && (doc.categories.items?.length ?? 0) > 0) return doc.categories
    let items = []
    try {
      const result = await zapierFetch(`${CATEGORIES_URL}?limit=100`)
      if (Array.isArray(result.json?.results)) {
        items = result.json.results
          .map(row => ({ slug: row.slug, title: row.title }))
          .filter(row => row.slug && row.slug !== 'all')
      }
    } catch {}
    if (items.length === 0) {
      // اگر دایرکتوری پاسخ نداد، دسته‌ها را از خود اپ‌های کش‌شده می‌سازیم.
      const appCategories = doc.catalog?.apps ?? []
      const titles = { google: 'گوگل', email: 'ایمیل', spreadsheets: 'صفحه‌گسترده', documents: 'اسناد', 'developer-tools': 'ابزار توسعه', crm: 'CRM', 'project-management': 'مدیریت پروژه', 'team-chat': 'چت تیمی', ecommerce: 'فروشگاه', 'marketing-automation': 'اتوماسیون بازاریابی', forms: 'فرم‌ها', 'zapier-tools': 'ابزارهای Zapier', phone: 'تلفن', calendar: 'تقویم', 'social-media': 'شبکه‌های اجتماعی', storage: 'ذخیره‌سازی', scheduling: 'زمان‌بندی', analytics: 'تحلیل' }
      const seen = new Map()
      for (const app of appCategories) for (const slug of app.categories) seen.set(slug, (seen.get(slug) ?? 0) + 1)
      items = [...seen.entries()].sort((a, b) => b[1] - a[1]).slice(0, 24).map(([slug]) => ({ slug, title: titles[slug] ?? slug }))
    }
    const next = { at: Date.now(), items }
    doc.categories = next
    saveDoc(doc)
    return next
  }

  // ── اتصال/قطع ─────────────────────────────────────────────────────────────
  async function startAuth(req) {
    const redirectUri = redirectUriOf(req)
    const { clientId, doc } = await clientFor(redirectUri)
    const { verifier, challenge } = pkce()
    const state = crypto.randomBytes(24).toString('base64url')
    doc.pending = { ...(doc.pending || {}), [state]: { verifier, redirectUri, clientId, createdAt: Date.now() } }
    saveDoc(doc)
    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: SCOPES,
      state,
      code_challenge: challenge,
      code_challenge_method: 'S256',
    })
    return { url: `${OAUTH_AUTHORIZE}?${params.toString()}`, redirectUri }
  }

  async function handleCallback(req, res, url) {
    const params = url.searchParams
    const code = params.get('code') || ''
    const state = params.get('state') || ''
    const doc = loadDoc()
    const pending = doc.pending?.[state]
    if (params.get('error')) {
      const error = String(params.get('error'))
      const description = String(params.get('error_description') || '')
      sendHtml(res, 400, page('اتصال Zapier انجام نشد', `${escapeHtml(description || error)}`))
      return
    }
    if (!code || !pending) {
      sendHtml(res, 400, page('درخواست اتصال معتبر نیست', 'ممکن است زمان این درخواست گذشته باشد. لطفاً از داشبورد دوباره «اتصال به Zapier» را بزنید.'))
      return
    }
    delete doc.pending[state]
    saveDoc(doc)
    const result = await zapierFetch(OAUTH_TOKEN, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: pending.redirectUri,
        client_id: pending.clientId,
        code_verifier: pending.verifier,
      }).toString(),
    })
    if (!result.ok || !result.json?.access_token) {
      const detail = result.json?.error_description || result.json?.error || `HTTP ${result.status}`
      sendHtml(res, 502, page('اتصال کامل نشد', `Zapier درخواست را نپذیرفت: ${escapeHtml(String(detail))}`))
      return
    }
    let email = ''
    try {
      const info = await zapierFetch(OAUTH_USERINFO, { headers: { authorization: `Bearer ${result.json.access_token}` } })
      email = info.json?.email ?? ''
    } catch {}
    await writeGrant({
      accessToken: result.json.access_token,
      refreshToken: result.json.refresh_token || null,
      expiresAt: Date.now() + Number(result.json.expires_in ?? 3600) * 1000,
      clientId: pending.clientId,
      redirectUri: pending.redirectUri,
      scope: result.json.scope ?? SCOPES,
      email,
      connectedAt: new Date().toISOString(),
    })
    session = { id: null, at: 0 }
    try { await ensureEntry(true) } catch (error) { log(`entry enable failed: ${error?.message || error}`) }
    sendHtml(res, 200, `${page('اتصال Zapier برقرار شد', `حساب ${escapeHtml(email || 'Zapier')} وصل شد. تا چند لحظهٔ دیگر خودکار به داشبورد برمی‌گردید…`)}<script>setTimeout(function(){location.href='/'},2500)</script>`)
  }

  async function disconnect() {
    const grant = await readGrant()
    let revoked = false
    let revokeError = null
    if (grant?.accessToken) {
      try {
        const result = await zapierFetch(OAUTH_REVOKE, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ token: grant.accessToken, client_id: grant.clientId ?? '' }).toString(),
        })
        revoked = result.ok
        if (!result.ok) revokeError = `HTTP ${result.status}`
      } catch (error) { revokeError = String(error?.message || error) }
    }
    await clearGrant()
    session = { id: null, at: 0 }
    try { await ensureEntry(false) } catch (error) { log(`entry disable failed: ${error?.message || error}`) }
    return { revoked, revokeError }
  }

  // ── اپ‌های متصل و اکشن‌ها ─────────────────────────────────────────────────
  async function connections() {
    const out = { apps: [], actions: [], connectedApps: [] }
    try {
      const inspected = toolJson(await callTool('inspect_zapier_actions', {}))
      const rows = Array.isArray(inspected) ? inspected : (inspected?.apps ?? inspected?.actions ?? [])
      for (const row of rows) {
        const name = row.app ?? row.app_name ?? row.name ?? ''
        const connections = row.connections ?? {}
        const total = Number(connections.total ?? (connections.default ? 1 : 0))
        const account = connections.default ?? null
        out.apps.push({
          app: name,
          selectedApi: row.selected_api ?? '',
          actionCount: Number(row.action_count ?? 0),
          connections: total,
          account: account?.title ?? '',
        })
        if (total > 0) out.connectedApps.push(name)
        out.actions.push({ name, count: Number(row.action_count ?? 0) })
      }
    } catch (error) { out.error = error?.message || String(error) }
    return out
  }

  /** جست‌وجو در اکشن‌های قابل افزودن (برای دکمهٔ «اتصال» در مارکت‌پلیس). */
  async function discover(query) {
    const result = toolJson(await callTool('discover_zapier_actions', { query }))
    const rows = Array.isArray(result) ? result : (result?.actions ?? result?.results ?? [])
    return rows
  }

  /**
   * آدرس اتصال یک اپ.
   * مسیر واقعی Zapier دو مرحله است: اول `discover_zapier_actions` شناسهٔ داخلی اپ
   * (`selected_api`) را می‌دهد، بعد `manage_zapier_connections` آدرس صفحهٔ اتصال
   * حساب (`auth_url`) را برمی‌گرداند. بدون شناسهٔ داخلی، Zapier فقط صفحهٔ معرفی
   * اپ را می‌دهد که برای کارفرما گیج‌کننده است.
   */
  async function connectUrl(app) {
    const name = String(app?.name ?? app?.slug ?? '').trim()
    let selectedApi = String(app?.selectedApi ?? '').trim()
    if (selectedApi === '' && name !== '') {
      try {
        const found = toolJson(await callTool('discover_zapier_actions', { app: name }))
        const rows = Array.isArray(found) ? found : (found?.apps ?? [])
        const exact = rows.find(row => String(row.app ?? '').toLowerCase() === name.toLowerCase())
        const chosen = exact ?? rows[0] ?? null
        selectedApi = String(chosen?.selected_api ?? '')
      } catch (error) { log(`discover failed for ${name}: ${error?.message || error}`) }
    }
    if (selectedApi !== '') {
      try {
        const result = toolJson(await callTool('manage_zapier_connections', { selected_api: selectedApi, app_display_name: name }))
        const url = result?.auth_url ?? result?.url ?? null
        if (typeof url === 'string' && /^https?:\/\//.test(url)) return { url, selectedApi, source: 'zapier' }
      } catch (error) { log(`manage connections failed for ${name}: ${error?.message || error}`) }
    }
    // آخرین راه: صفحهٔ خود سرویس MCP Zapier (نه صفحهٔ تبلیغاتی اپ).
    return { url: 'https://mcp.zapier.com/', selectedApi, source: 'fallback' }
  }

  /** فعال‌سازی خودکار اکشن‌های اپ‌های متصل. */
  async function syncTools() {
    const result = toolJson(await callTool('auto_provision_mcp', {}))
    return { result, tools: (await listTools().catch(() => [])).map(tool => tool.name) }
  }

  // ── مسیریابی ──────────────────────────────────────────────────────────────
  async function handle(req, res, sub, trustCtx) {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const method = req.method ?? 'GET'
    const action = sub.replace(/^\/+/, '')

    // callback عمومی است (مرورگر از دامنهٔ Zapier می‌آید) ولی با پارامتر state محافظت می‌شود.
    if (action === 'callback') {
      await handleCallback(req, res, url)
      return true
    }

    const scope = trustCtx ?? ctx
    const connection = (() => { try { return scope.get?.('connection') ?? scope.connection } catch { return undefined } })()
    const rejection = connection?.requestRejection?.({ headers: req.headers })
    if (rejection !== undefined) {
      sendJson(res, rejection, { error: 'دسترسی به این سرویس مجاز نیست.' })
      return true
    }

    const body = async () => {
      const chunks = []
      let size = 0
      for await (const chunk of req) {
        size += chunk.length
        if (size > 64 * 1024) throw new ZapierError(413, 'حجم درخواست بیش از حد مجاز است.')
        chunks.push(chunk)
      }
      if (size === 0) return {}
      try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { throw new ZapierError(400, 'بدنهٔ JSON معتبر نیست.') }
    }

    try {
      if (method === 'GET' && (action === '' || action === 'state')) {
        void ensureEntry(Boolean((await readGrant())?.accessToken)).catch(() => {})
        sendJson(res, 200, { ok: true, ...(await publicState(req)) })
        return true
      }

      if (method === 'GET' && action === 'start') {
        sendJson(res, 200, { ok: true, ...(await startAuth(req)) })
        return true
      }

      if (method === 'POST' && action === 'disconnect') {
        const result = await disconnect()
        sendJson(res, 200, { ok: true, ...result, ...(await publicState(req)) })
        return true
      }

      if (method === 'GET' && action === 'catalog') {
        const pages = Math.min(10, Math.max(1, Number(url.searchParams.get('pages') || 3)))
        const force = url.searchParams.get('refresh') === '1'
        const data = await catalog({ force, pages })
        sendJson(res, 200, { ok: true, total: data.total, cachedAt: data.at, apps: data.apps })
        return true
      }

      if (method === 'GET' && action === 'categories') {
        const data = await categories({ force: url.searchParams.get('refresh') === '1' })
        sendJson(res, 200, { ok: true, items: data.items })
        return true
      }

      if (method === 'GET' && action === 'connections') {
        sendJson(res, 200, { ok: true, ...(await connections()) })
        return true
      }

      if (method === 'POST' && action === 'discover') {
        const payload = await body()
        sendJson(res, 200, { ok: true, results: await discover(String(payload.query ?? '')) })
        return true
      }

      if (method === 'POST' && action === 'connect-app') {
        const payload = await body()
        sendJson(res, 200, { ok: true, ...(await connectUrl(payload.app ?? {})) })
        return true
      }

      if (method === 'POST' && action === 'sync-tools') {
        sendJson(res, 200, { ok: true, ...(await syncTools()) })
        return true
      }

      if (method === 'GET' && action === 'tools') {
        sendJson(res, 200, { ok: true, tools: await listTools() })
        return true
      }

      if (method === 'POST' && action === 'call') {
        const payload = await body()
        const result = await callTool(String(payload.name ?? ''), payload.arguments ?? {})
        sendJson(res, 200, { ok: true, result })
        return true
      }

      if (method === 'POST' && action === 'sync') {
        const result = await ensureEntry(Boolean((await readGrant())?.accessToken))
        sendJson(res, 200, { ok: true, ...result, ...(await publicState(req)) })
        return true
      }

      sendJson(res, 404, { error: 'مسیر Zapier یافت نشد.' })
      return true
    } catch (error) {
      const status = error instanceof ZapierError ? error.status : 500
      const message = error instanceof ZapierError ? error.message : 'خطای داخلی Zapier.'
      sendJson(res, status, { ok: false, error: message, detail: error?.detail ?? null })
      return true
    }
  }

  return { handle, ensureEntry, publicState, disconnect, catalog, accessToken, refreshGrant }
}

// ── کمک‌های HTML ────────────────────────────────────────────────────────────

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]))
}

function page(title, text) {
  return `<!doctype html><html lang="fa" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title>
<style>body{margin:0;background:#0f1013;color:#e9eaee;font-family:system-ui,Tahoma,sans-serif;display:grid;place-items:center;min-height:100vh}
.card{max-width:520px;margin:20px;background:#17181d;border:1px solid #262832;border-radius:16px;padding:26px;line-height:2}
h1{font-size:20px;margin:0 0 10px}p{color:#c9ccd4;font-size:14px}</style></head>
<body><div class="card"><h1>${escapeHtml(title)}</h1><p>${text}</p>
<p><a href="/" style="color:#7aa2ff">بازگشت به داشبورد</a></p></div></body></html>`
}

function sendJson(res, status, payload) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(payload))
}

function sendHtml(res, status, html) {
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end(html)
}
