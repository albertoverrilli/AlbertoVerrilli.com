/**
 * Accounts for Φωνή: username + password, and one saved progress blob per user.
 *
 * Deployed as a Vercel function on the website: copy this file to
 * `api/phone-greek.mjs` in the AlbertoVerrilli.com repo. It needs an
 * Upstash Redis store connected to that Vercel project, which provides
 * KV_REST_API_URL / KV_REST_API_TOKEN (or UPSTASH_REDIS_REST_URL / _TOKEN).
 *
 * Every request is POST {op, ...} with JSON in and out. Signed-in ops send
 * `Authorization: Bearer <token>`. Tokens are random and stored server side,
 * so no secret key is needed and signing out really ends a session.
 *
 *   signup  {username, password}       -> {token, username}
 *   login   {username, password}       -> {token, username}
 *   load                                -> {progress, updatedAt}
 *   save    {progress}                  -> {updatedAt}
 *   logout                              -> {}
 *   delete  {password}                  -> {}
 *
 * No dependencies: passwords are hashed with Node's scrypt.
 */
import { randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'

const scrypt = promisify(scryptCb)

const SESSION_DAYS = 90
const MAX_PROGRESS_BYTES = 200_000
const MAX_FAILS = 10 // wrong passwords per username per 15 minutes
const MAX_SIGNUPS = 10 // new accounts per IP per hour
const USERNAME = /^[a-z0-9_.-]{3,24}$/

export class ApiError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

const k = {
  user: (u) => `grc:user:${u}`,
  progress: (u) => `grc:progress:${u}`,
  session: (t) => `grc:session:${t}`,
  sessions: (u) => `grc:sessions:${u}`,
  fails: (u) => `grc:fails:${u}`,
  signups: (ip) => `grc:signups:${ip}`,
}

async function hashPassword(password, salt = randomBytes(16).toString('hex')) {
  const hash = /** @type {Buffer} */ (await scrypt(password, salt, 64)).toString('hex')
  return { salt, hash }
}

async function checkPassword(password, user) {
  const { hash } = await hashPassword(password, user.salt)
  return timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(user.hash, 'hex'))
}

function cleanUsername(u) {
  const name = String(u ?? '')
    .trim()
    .toLowerCase()
  if (!USERNAME.test(name)) throw new ApiError(400, 'Usernames are 3–24 characters: letters, digits, dot, dash or underscore.')
  return name
}

function cleanPassword(p) {
  const pw = String(p ?? '')
  if (pw.length < 6) throw new ApiError(400, 'Passwords need at least 6 characters.')
  if (pw.length > 200) throw new ApiError(400, 'That password is too long.')
  return pw
}

/**
 * The store is a small Redis-like interface, so tests can pass an in-memory one.
 * @typedef {{
 *   get(key: string): Promise<string | null>,
 *   set(key: string, value: string, opts?: { nx?: boolean, ex?: number }): Promise<boolean>,
 *   del(...keys: string[]): Promise<void>,
 *   incr(key: string, ex: number): Promise<number>,
 *   expire(key: string, ex: number): Promise<void>,
 *   sadd(key: string, member: string): Promise<void>,
 *   srem(key: string, member: string): Promise<void>,
 *   smembers(key: string): Promise<string[]>,
 * }} Store
 */

async function newSession(store, username) {
  const token = randomBytes(32).toString('base64url')
  await store.set(k.session(token), username, { ex: SESSION_DAYS * 86400 })
  await store.sadd(k.sessions(username), token)
  return token
}

async function whoIs(store, token) {
  if (!token) throw new ApiError(401, 'Please sign in.')
  const username = await store.get(k.session(token))
  if (!username) throw new ApiError(401, 'Your session has expired. Please sign in again.')
  await store.expire(k.session(token), SESSION_DAYS * 86400) // sliding expiry
  return username
}

async function verify(store, username, password) {
  const fails = Number((await store.get(k.fails(username))) ?? 0)
  if (fails >= MAX_FAILS) throw new ApiError(429, 'Too many wrong passwords. Try again in 15 minutes.')
  const raw = await store.get(k.user(username))
  const ok = raw ? await checkPassword(password, JSON.parse(raw)) : false
  if (!ok) {
    await store.incr(k.fails(username), 900)
    throw new ApiError(401, 'Wrong username or password.')
  }
  await store.del(k.fails(username))
}

/**
 * @param {Store} store
 * @param {{ op?: string, body?: any, token?: string, ip?: string }} req
 */
export async function handle(store, { op, body = {}, token, ip = 'unknown' }) {
  switch (op) {
    case 'signup': {
      const username = cleanUsername(body.username)
      const password = cleanPassword(body.password)
      if ((await store.incr(k.signups(ip), 3600)) > MAX_SIGNUPS)
        throw new ApiError(429, 'Too many new accounts from this network. Try again later.')
      const user = { ...(await hashPassword(password)), created: Date.now() }
      if (!(await store.set(k.user(username), JSON.stringify(user), { nx: true })))
        throw new ApiError(409, 'That username is taken.')
      return { token: await newSession(store, username), username }
    }
    case 'login': {
      const username = cleanUsername(body.username)
      await verify(store, username, String(body.password ?? ''))
      return { token: await newSession(store, username), username }
    }
    case 'load': {
      const username = await whoIs(store, token)
      const raw = await store.get(k.progress(username))
      return raw ? JSON.parse(raw) : { progress: null, updatedAt: 0 }
    }
    case 'save': {
      const username = await whoIs(store, token)
      if (!body.progress || typeof body.progress !== 'object') throw new ApiError(400, 'Missing progress.')
      const updatedAt = Date.now()
      const json = JSON.stringify({ progress: body.progress, updatedAt })
      if (json.length > MAX_PROGRESS_BYTES) throw new ApiError(413, 'Progress is too large to save.')
      await store.set(k.progress(username), json)
      return { updatedAt }
    }
    case 'logout': {
      const username = token ? await store.get(k.session(token)) : null
      if (username) {
        await store.del(k.session(token))
        await store.srem(k.sessions(username), token)
      }
      return {}
    }
    case 'delete': {
      const username = await whoIs(store, token)
      await verify(store, username, String(body.password ?? ''))
      const tokens = await store.smembers(k.sessions(username))
      await store.del(k.user(username), k.progress(username), k.sessions(username), ...tokens.map(k.session))
      return {}
    }
    default:
      throw new ApiError(400, 'Unknown request.')
  }
}

/** Upstash Redis over its REST API (plain fetch, no SDK). */
export function upstashStore(url, token) {
  const cmd = async (...args) => {
    const r = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(args),
    })
    const data = await r.json()
    if (data.error) throw new Error(data.error)
    return data.result
  }
  return {
    get: (key) => cmd('GET', key),
    set: async (key, value, opts = {}) => {
      const args = ['SET', key, value]
      if (opts.nx) args.push('NX')
      if (opts.ex) args.push('EX', String(opts.ex))
      return (await cmd(...args)) === 'OK'
    },
    del: async (...keys) => void (keys.length && (await cmd('DEL', ...keys))),
    incr: async (key, ex) => {
      const n = await cmd('INCR', key)
      if (n === 1) await cmd('EXPIRE', key, String(ex))
      return n
    },
    expire: async (key, ex) => void (await cmd('EXPIRE', key, String(ex))),
    sadd: async (key, m) => void (await cmd('SADD', key, m)),
    srem: async (key, m) => void (await cmd('SREM', key, m)),
    smembers: (key) => cmd('SMEMBERS', key),
  }
}

/** Upstash from the environment, or null when no store is connected. */
function envStore() {
  const c = findCredentials(process.env)
  return c ? upstashStore(c.url, c.token) : null
}

/**
 * Upstash REST credentials from the environment. Vercel may add a prefix of
 * your choosing when it connects the database (e.g. MYDB_KV_REST_API_URL), so
 * any prefix is accepted as long as the URL and token share it.
 * @param {Record<string, string | undefined>} env
 */
export function findCredentials(env) {
  const pairs = [
    ['KV_REST_API_URL', 'KV_REST_API_TOKEN'],
    ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN'],
    ['REDIS_REST_URL', 'REDIS_REST_TOKEN'],
  ]
  const names = Object.keys(env).sort((a, b) => a.length - b.length) // exact names first
  for (const [urlName, tokenName] of pairs)
    for (const name of names) {
      if (!name.endsWith(urlName) || !env[name]) continue
      const token = env[name.slice(0, -urlName.length) + tokenName]
      if (token) return { url: env[name], token }
    }
  return null
}

/** What the GET check reports when no usable credentials are found, to help set it up. */
function setupHint(env) {
  const names = Object.keys(env)
  if (names.some((n) => /REST_API_URL$|REDIS_REST_URL$/.test(n))) return 'found a REST URL but no matching token'
  if (names.some((n) => /(^|_)(REDIS|KV)_URL$/.test(n)))
    return 'found only a redis:// URL; connect Upstash, which provides a REST API'
  return 'no database variables found; connect the database and redeploy'
}

/**
 * A Vercel-style (req, res) handler over the given store.
 * @param {() => Store | null} getStore
 */
export function makeHandler(getStore) {
  return async function handler(req, res) {
    // Auth is a bearer token, never a cookie, so allowing any origin is safe and
    // lets the Android app (https://localhost) and local dev call it too.
    res.setHeader('Access-Control-Allow-Origin', '*')
    res.setHeader('Access-Control-Allow-Methods', 'POST, GET, OPTIONS')
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
    res.setHeader('Cache-Control', 'no-store')
    if (req.method === 'OPTIONS') return res.status(204).end()

    const store = getStore()
    if (req.method === 'GET')
      return res
        .status(200)
        .json(store ? { ok: true, storage: true } : { ok: true, storage: false, hint: setupHint(process.env) })
    if (req.method !== 'POST') return res.status(405).json({ error: 'Use POST.' })
    if (!store) return res.status(503).json({ error: 'Accounts are not set up on the server yet.' })

    let body = req.body
    if (typeof body === 'string') {
      try {
        body = JSON.parse(body)
      } catch {
        body = {}
      }
    }
    body ??= {}
    const auth = String(req.headers.authorization ?? '')
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : undefined
    const ip =
      String(req.headers['x-forwarded-for'] ?? '')
        .split(',')[0]
        .trim() || 'unknown'
    try {
      res.status(200).json(await handle(store, { op: body.op, body, token, ip }))
    } catch (e) {
      if (e instanceof ApiError) return res.status(e.status).json({ error: e.message })
      console.error(e)
      res.status(500).json({ error: 'Something went wrong on the server.' })
    }
  }
}

/** Vercel entry point. */
export default makeHandler(envStore)
