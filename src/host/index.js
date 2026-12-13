/**
 * dsh-zapier-mcp — نیمهٔ Host.
 *
 * سرویس اتصال «Zapier MCP» برای پنل «مدیریت اتصالات»: جریان OAuth (DCR + PKCE)،
 * نگه‌داری توکن‌ها در سرویس credentials خود DSH، ثبت خودکار سرور MCP در
 * mcp-manager، فهرست اپ‌های قابل اتصال و پل زدن به ابزارهای meta سرور Zapier.
 *
 * هیچ توکنی در فایل پیکربندی نوشته نمی‌شود: توکن دسترسی به‌صورت مرجع
 * `ZAPIER_MCP_TOKEN` ذخیره و در هدر سرور با `${credential:ZAPIER_MCP_TOKEN}`
 * ارجاع داده می‌شود.
 */
import { createZapier } from './zapier.js'

export const name = 'zapier-mcp'
export const inject = ['settings']

const ROUTE = '/zapier-mcp/api'

export function apply(ctx) {
  const zapier = createZapier(ctx)

  /**
   * تمدید پیش‌دستانهٔ توکن Zapier.
   *
   * 🔴 چرا لازم است؟ مسیر MCP توکن را از اعتبارنامهٔ ثابت
   *    `${credential:ZAPIER_MCP_TOKEN}` می‌خواند. اگر توکن فقط «در زمان
   *    درخواست» تازه شود، تا اولین درخواستِ پس از انقضا کهنه می‌ماند و آن
   *    درخواست با ۴۰۱ شکست می‌خورد. این تایمر اعتبارنامه را زودتر از انقضا
   *    تازه نگه می‌دارد.
   *    هر خطا بی‌صدا رد می‌شود؛ اگر اتصال نباشد یا توکن مرده باشد، کاربر
   *    باید دوباره وصل شود و پیام همان مسیر عادی نمایش داده می‌شود.
   */
  const REFRESH_EVERY_MS = 30 * 60 * 1000
  try {
    const timer = setInterval(() => {
      zapier.refreshGrant(true).catch(() => {})
    }, REFRESH_EVERY_MS)
    timer.unref?.()
    ctx.effect(() => () => clearInterval(timer), 'zapier: proactive token refresh')
  } catch { /* بدون تایمر هم مسیر عادی کار می‌کند */ }

  ctx.inject(['webServer', 'connection'], routeCtx => {
    routeCtx.effect(
      () => routeCtx.webServer.register({
        kind: 'prefix',
        path: ROUTE,
        handler: (req, res) => {
          const url = new URL(req.url ?? '/', 'http://localhost')
          const sub = url.pathname.slice(ROUTE.length) || '/'
          return zapier.handle(req, res, sub, routeCtx)
        },
      }),
      'zapier-mcp: routes',
    )
  })
}
