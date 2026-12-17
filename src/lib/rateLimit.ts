import type { Request } from 'express'
import { rateLimit as expressRateLimit, type ClientRateLimitInfo, type Options, type Store } from 'express-rate-limit'

/**
 * Lazy in-memory store with no global `setInterval`, so it works cleanly inside
 * Cloudflare Workers isolates (which forbid timers during module startup) as well as Node/Vercel.
 */
class LazyMemoryStore implements Store {
  private windowMs = 60_000
  private hits = new Map<string, { count: number; resetAt: number }>()

  init(options: Options) {
    this.windowMs = options.windowMs
  }

  increment(key: string): ClientRateLimitInfo {
    const now = Date.now()
    if (this.hits.size > 2000) {
      for (const [k, v] of this.hits) {
        if (v.resetAt <= now) this.hits.delete(k)
      }
    }
    const existing = this.hits.get(key)
    if (!existing || existing.resetAt <= now) {
      const resetAt = now + this.windowMs
      this.hits.set(key, { count: 1, resetAt })
      return { totalHits: 1, resetTime: new Date(resetAt) }
    }
    existing.count += 1
    return { totalHits: existing.count, resetTime: new Date(existing.resetAt) }
  }

  decrement(key: string) {
    const existing = this.hits.get(key)
    if (existing && existing.count > 0) existing.count -= 1
  }

  resetKey(key: string) {
    this.hits.delete(key)
  }

  resetAll() {
    this.hits.clear()
  }
}

function clientIp(req: Request): string {
  const cfIp = req.headers['cf-connecting-ip']
  if (typeof cfIp === 'string' && cfIp.trim()) return cfIp.trim()
  const xff = req.headers['x-forwarded-for']
  if (typeof xff === 'string' && xff.trim()) return xff.split(',')[0]!.trim()
  return req.ip || req.socket?.remoteAddress || 'unknown'
}

export function rateLimit(options: Partial<Options>) {
  return expressRateLimit({
    store: new LazyMemoryStore(),
    keyGenerator: clientIp,
    validate: false,
    ...options,
  })
}
