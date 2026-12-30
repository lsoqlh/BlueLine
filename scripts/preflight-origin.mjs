import { siteOrigin } from '../server/shared/site-origin.mjs'
import { loadEnv } from '../server/shared/env.mjs'

loadEnv()
const origin = siteOrigin(process.env.BL_SITE_ORIGIN || process.env.BLUE_LINE_SITE_URL)
if (!origin) throw new Error('Set BLUE_LINE_SITE_URL or BL_SITE_ORIGIN to the public HTTPS origin before prerendering.')
console.log('Prerender origin', origin)
