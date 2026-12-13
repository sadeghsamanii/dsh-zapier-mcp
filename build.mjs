/**
 * ساخت نیمهٔ Host پلاگین Zapier بدون هیچ وابستگی بیرونی.
 * lib/index.js یک پوستهٔ نازک است که هر بار فعال‌سازی، impl.js را تازه بارگذاری
 * می‌کند تا تغییر کد بدون ری‌استارت کل سرور اثر کند.
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const outDir = join(here, 'lib')
await mkdir(outDir, { recursive: true })

await writeFile(join(outDir, 'zapier.js'), await readFile(join(here, 'src/host/zapier.js'), 'utf8'), 'utf8')
await writeFile(join(outDir, 'impl.js'), await readFile(join(here, 'src/host/index.js'), 'utf8'), 'utf8')

const stub = [
  `/** Entry stub for dsh-zapier-mcp: loads the real host module fresh on every activation. */`,
  `export const name = 'zapier-mcp'`,
  `export const inject = ['settings']`,
  `export async function apply(ctx) {`,
  `  const url = new URL('./impl.js?rev=' + Date.now(), import.meta.url).href`,
  `  const impl = await import(url)`,
  `  return impl.apply(ctx)`,
  `}`,
  '',
].join('\n')
await writeFile(join(outDir, 'index.js'), stub, 'utf8')
console.log('built lib/index.js, lib/impl.js and lib/zapier.js')
