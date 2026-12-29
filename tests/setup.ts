import { createRequire } from 'node:module'

/**
 * APAY works inside one company at a time (X-Company header). Existing tests were written before companies, so
 * APAY requests default to ASC here; a test that sets its own X-Company keeps it.
 */
const require = createRequire(import.meta.url)
const Test = require('supertest/lib/test.js') as { prototype: { end: (...args: unknown[]) => unknown; url: string; _header: Record<string, string>; set: (k: string, v: string) => unknown } }
const end = Test.prototype.end
Test.prototype.end = function (this: typeof Test.prototype, ...args: unknown[]) {
  if (/\/apay\//.test(this.url) && this._header['x-company'] === undefined) this.set('X-Company', 'ASC')
  return end.apply(this, args)
}
