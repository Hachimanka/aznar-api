export type EdgeRateLimiter = {
  limit(options: { key: string }): Promise<{ success: boolean }>
}

export type EdgeRateLimitEnv = {
  AUTH_LOGIN_LIMITER?: EdgeRateLimiter
  AUTH_RESET_LIMITER?: EdgeRateLimiter
}

const RESET_PATHS = new Set([
  '/auth/forgot-password',
  '/auth/apay/forgot-password',
  '/auth/apay/reset-password',
])

/**
 * Edge rate-limit check for Cloudflare Workers (shared across isolates via Cloudflare's
 * Rate Limiting binding). Runs before Express and before opening a DB connection.
 */
export async function checkEdgeAuthRateLimit(
  request: Request,
  env: EdgeRateLimitEnv,
  corsOrigins: string[],
): Promise<Response | null> {
  if (request.method !== 'POST') return null

  const path = new URL(request.url).pathname.replace(/\/+$/, '')
  let limiter: EdgeRateLimiter | undefined
  let bucket: string
  let message: string

  if (path === '/auth/login') {
    limiter = env.AUTH_LOGIN_LIMITER
    bucket = 'login'
    message = 'Too many sign-in attempts. Please wait a minute and try again.'
  } else if (RESET_PATHS.has(path)) {
    limiter = env.AUTH_RESET_LIMITER
    bucket = 'reset'
    message = 'Too many reset requests. Please wait a minute and try again.'
  } else {
    return null
  }

  if (!limiter) return null

  const rawIp = request.headers.get('cf-connecting-ip')
  const ip = rawIp?.split(',')[0]?.trim() || 'unknown'
  const { success } = await limiter.limit({ key: `${bucket}:${ip}` })
  if (success) return null

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'Retry-After': '60',
  }
  const origin = request.headers.get('origin')
  if (origin && corsOrigins.includes(origin)) {
    headers['Access-Control-Allow-Origin'] = origin
    headers['Access-Control-Allow-Credentials'] = 'true'
    headers['Vary'] = 'Origin'
  }

  return new Response(JSON.stringify({ message }), { status: 429, headers })
}
