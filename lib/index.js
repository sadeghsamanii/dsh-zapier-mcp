/** Entry stub for dsh-zapier-mcp: loads the real host module fresh on every activation. */
export const name = 'zapier-mcp'
export const inject = ['settings']
export async function apply(ctx) {
  const url = new URL('./impl.js?rev=' + Date.now(), import.meta.url).href
  const impl = await import(url)
  return impl.apply(ctx)
}
