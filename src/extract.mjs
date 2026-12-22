import { runInNewContext } from 'node:vm'

/* ---- vv  parsing logic, written by deepSeek  vv ---- */
/** Balanced JSON object/array starting at src[i] (src[i] must be '{' or '['). */
function sliceJson(src, i) {
  let depth = 0, inStr = false
  for (let j = i; j < src.length; j++) {
    const c = src.charCodeAt(j)
    if (inStr) {
      if (c === 0x5c) { j++; continue }    // backslash -> skip escaped char
      if (c === 0x22) inStr = false        // closing "
      continue
    }
    if (c === 0x22) { inStr = true; continue }
    if (c === 0x7b || c === 0x5b) depth++               // { or [
    else if (c === 0x7d || c === 0x5d) {                // } or ]
      if (--depth === 0) return src.slice(i, j + 1)
      if (depth < 0) return null
    }
  }
  return null                                           // unterminated
}
/** Length of a JS string literal starting at src[i] (quote " or '), incl. quotes; -1 if unterminated. */
function sliceJsString(src, i) {
  const q = src[i]
  if (q !== '"' && q !== "'") return -1
  for (let j = i + 1; j < src.length; j++) {
    const c = src.charCodeAt(j)
    if (c === 0x5c) { j++; continue }                   // \-escape
    if (src[j] === q) return j - i + 1
  }
  return -1
}
function parseJsString(lit) {
  if (lit[0] === '"') return JSON.parse(lit)            // JSON.parse handles \", \u003c, \n, ...
  // single-quoted: parse it as JS in an empty sandbox, literal only, 50 ms budget
  return runInNewContext(lit, Object.create(null), { timeout: 50 })
}
/** A decoded quoted value may itself be JSON (double-encoded); a flight reference like "$89:0:props:value" is not. */
function decodeEmbedded(s) {
  if (typeof s !== 'string') return s
  const t = s.trim()
  if (t[0] !== '{' && t[0] !== '[' && t[0] !== '"') return s
  try { return JSON.parse(t) } catch { return s }
}
const SEP = /^(?:["'\]]\s*)*[:=]\s*/   // handles  `=`, `["pageBootstrap"]=`, `"pageBootstrap":`
/** Yields every parseable value assigned to / stored under `needle` in `text`. */
export function* candidates(text, needle) {
  let from = 0
  while ((from = text.indexOf(needle, from)) !== -1) {
    const after = from + needle.length
    from = after                                        // advance the cursor
    const m = SEP.exec(text.slice(after, after + 64))   // bounded look-ahead
    if (!m) continue
    const i = after + m[0].length
    const ch = text[i]

    if (ch === '{' || ch === '[') {
      const json = sliceJson(text, i)
      if (json) { try { yield JSON.parse(json) } catch {} }
    } else if (ch === '"' || ch === "'") {               // plain string / flight reference
      const n = sliceJsString(text, i)
      if (n > 0) {
        try { yield decodeEmbedded(parseJsString(text.slice(i, i + n))) } catch {}
      }
    }
  }
}
/** Rebuild the RSC flight text from self.__next_f.push([1,"..."]) chunks. */
export function flightPayload(html) {
  const re = /__next_f\s*\.\s*push\(\s*\[\s*1\s*,\s*"((?:[^"\\]|\\.)*)"\s*\]\s*\)/g
  let m, out = ''
  while ((m = re.exec(html)) !== null) {
    try {
      out += JSON.parse('"' + m[1] + '"')
    } catch {}
  }
  return out
}

/* ---- vv  RSC flight reference resolution  vv ---- */
const UNRESOLVED = Symbol('unresolved')

/**
 * Parse an RSC flight stream (the output of flightPayload) into Map<hexId, value>.
 * Rows are `<hexId>:<json>` (chunk payload) or `<hexId>:T<hexLen>,<text>` (text blob).
 * Rows that aren't JSON — e.g. Next.js module rows `d8:I[9824,["chunks/…"],"default"]` —
 * are kept as raw strings.
 */
export function flightChunks(flight) {
  const chunks = new Map()
  let i = 0
  while (i < flight.length) {
    if (flight[i] === '\n' || flight[i] === '\r') { i++; continue }
    const colon = flight.indexOf(':', i)
    if (colon === -1) break
    const idText = flight.slice(i, colon)
    if (!/^[0-9a-fA-F]+$/.test(idText)) {               // not a row id: skip this line
      const eol = flight.indexOf('\n', i)
      if (eol === -1) break
      i = eol + 1
      continue
    }
    const id = parseInt(idText, 16)
    const j = colon + 1
    if (flight[j] === 'T') {                            // text row: T<hexLen>,<text…>
      const comma = flight.indexOf(',', j)
      const len = parseInt(flight.slice(j + 1, comma), 16)
      chunks.set(id, flight.slice(comma + 1, comma + 1 + len))
      i = comma + 2 + len                               // skip the trailing newline
      continue
    }
    let eol = flight.indexOf('\n', j)
    if (eol === -1) eol = flight.length
    const raw = flight.slice(j, eol)
    try { chunks.set(id, JSON.parse(raw)) } catch { chunks.set(id, raw) }
    i = eol + 1
  }
  return chunks
}

/**
 * One step of a reference path: a numeric segment indexes an array, `props`/`type`/`key`
 * address a serialized element tuple `["$", type, key, props]`, anything else is a property.
 */
function stepPath(cur, seg) {
  if (cur === null || typeof cur !== 'object') return undefined
  if (Array.isArray(cur)) {
    if (/^\d+$/.test(seg)) return cur[Number(seg)]
    if (cur[0] === '$' && cur.length === 4) {           // ["$", type, key, props]
      if (seg === 'props') return cur[3]
      if (seg === 'type') return cur[1]
      if (seg === 'key') return cur[2]
    }
    return undefined
  }
  return Object.hasOwn(cur, seg) ? cur[seg] : undefined
}

/**
 * Resolver over a flight chunk table. `resolve(value)` deep-resolves every reference
 * ("$89", "$89:0:props:value", "$Ld8", "$@1", …) inside the value, and returns
 * `undefined` when the value itself is a reference that cannot be resolved.
 * Unresolvable nested references (missing chunk, cycle) are left in place as strings.
 */
export function createFlightResolver(chunks) {
  const cache = new Map()                               // chunk id -> resolved value
  const busy = new Set()                                // chunk ids being resolved (cycle guard)

  const resolveRef = (s) => {
    if (s.length < 2 || s[0] !== '$') return UNRESOLVED
    if (s === '$undefined') return undefined
    if (s === '$NaN') return NaN
    if (s === '$Infinity') return Infinity
    if (s === '$-Infinity') return -Infinity
    if (s[1] === '$') return s.slice(1)                 // "$$…" escapes a literal "$…"
    if (/^\$D\d{4}-/.test(s)) return new Date(s.slice(2))             // "$D<iso date>"
    if (/^\$n[0-9a-fA-F]+$/.test(s)) return parseInt(s.slice(2), 16)  // "$n<hex>"
    const m = /^\$([0-9a-fA-F]+)(?::(.*))?$/.exec(s)                   // "$<id>[:<path>]"
      || /^\$[A-Za-z]([0-9a-fA-F]+)(?::(.*))?$/.exec(s)                // "$Ld8", "$@1", "$F1", …
    return m ? resolvePath(parseInt(m[1], 16), m[2]) : UNRESOLVED
  }

  const deref = (v) => {                                // follow a chain of reference strings
    for (let hops = 0; typeof v === 'string' && hops < 32; hops++) {
      const next = resolveRef(v)
      if (next === UNRESOLVED) return v
      v = next
    }
    return v
  }

  const resolvePath = (id, path) => {
    let cur = getChunk(id)
    if (cur === UNRESOLVED) return UNRESOLVED
    if (!path) return cur
    for (const seg of path.split(':')) {
      cur = stepPath(deref(cur), seg)
      if (cur === undefined) return UNRESOLVED
    }
    return deref(cur)
  }

  const getChunk = (id) => {
    if (cache.has(id)) return cache.get(id)
    if (!chunks.has(id) || busy.has(id)) return UNRESOLVED
    busy.add(id)
    let value
    try { value = deepResolve(chunks.get(id)) } finally { busy.delete(id) }
    cache.set(id, value)
    return value
  }

  const deepResolve = (value) => {
    if (typeof value === 'string') {
      const ref = resolveRef(value)
      return ref === UNRESOLVED ? value : deref(ref)
    }
    if (Array.isArray(value)) return value.map(deepResolve)
    if (value !== null && typeof value === 'object') {
      const out = {}
      for (const k of Object.keys(value)) out[k] = deepResolve(value[k])
      return out
    }
    return value
  }

  return {
    chunks,
    resolve(value) {
      if (typeof value === 'string') {
        if (value[0] !== '$') return value              // plain string, not a reference
        const out = deref(value)
        return out === value ? undefined : out          // reference that didn't resolve
      }
      return deepResolve(value)
    },
  }
}

/**
 * Open `url` in `page`, find the value stored under `object` ("pageBootstrap" by default)
 * and return the JSON behind it — following RSC flight references into the flight chunk
 * table when the value found inline is only something like "$89:0:props:value".
 */
export async function extractDataFromPage(page, url, object = 'pageBootstrap') {
  const res = await page.goto(url)
  if (res?.status() !== 200) {
    throw new Error(`Failed to extract data: response code ${res?.status()} loading ${url}`)
  }

  const body = (await res.body()).toString('utf8')
  const flight = flightPayload(body)
  let resolver
  const resolve = (v) => (resolver ??= createFlightResolver(flightChunks(flight))).resolve(v)

  let plainString
  for (const text of [body, flight]) {
    for (const raw of candidates(text, object)) {
      const v = resolve(raw)
      if (v === undefined) continue                     // dangling reference: keep looking
      if (typeof v === 'string') { plainString ??= v; continue }   // prefer the real object over a stray string
      return v
    }
  }
  return plainString
}
/* ---- ^^  end parsing logic  ^^ ---- */
