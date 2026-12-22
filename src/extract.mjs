import { runInNewContext } from 'node:vm'

/* ---- vv  parsing logic, written by deepSeek  vv ---- */
/** Balanced JSON object/array starting at src[i] (src[i] must be '{' or '['). */
function sliceJson(src, i) {
  let depth = 0, inStr = false
  for (let j = i; j < src.length; j++) {
    const c = src.charCodeAt(j)
    if (inStr) {
      if (c === 0x5c) { j++; continue; }   // backslash -> skip escaped char
      if (c === 0x22) inStr = false        // closing "
      continue
    }
    if (c === 0x22) { inStr = true; continue; }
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
    if (c === 0x5c) { j++; continue; }                  // \-escape
    if (src[j] === q) return j - i + 1
  }
  return -1
}
function parseJsString(lit) {
  if (lit[0] === '"') return JSON.parse(lit)            // JSON.parse handles \", \u003c, \n, ...
  // single-quoted: parse it as JS in an empty sandbox, literal only, 50 ms budget
  return runInNewContext(lit, Object.create(null), { timeout: 50 })
}
const SEP = /^(?:["'\]]\s*)*[:=]\s*/   // handles  `=`, `["pageBootstrap"]=`, `"pageBootstrap":`
/** Yields every parseable value assigned to / stored under pageBootstrap in `text`. */
function* candidates(text) {
  const NEEDLE = 'pageBootstrap'
  let from = 0
  while ((from = text.indexOf(NEEDLE, from)) !== -1) {
    const after = from + NEEDLE.length
    from = after                                        // advance the cursor
    const m = SEP.exec(text.slice(after, after + 64))   // bounded look-ahead
    if (!m) continue
    const i = after + m[0].length
    const ch = text[i]

    if (ch === '{' || ch === '[') {
      const json = sliceJson(text, i)
      if (json) { try { yield JSON.parse(json); } catch {} }
    } else if (ch === '"' || ch === "'") {               // double-encoded value / JSON.parse("...")
      const n = sliceJsString(text, i)
      if (n > 0) {
        try {
          const inner = parseJsString(text.slice(i, i + n))
          yield typeof inner === 'string' ? JSON.parse(inner) : inner
        } catch {}
      }
    }
  }
}
/** Rebuild the RSC flight text from self.__next_f.push([1,"..."]) chunks. */
function flightPayload(html) {
  const re = /__next_f\s*\.\s*push\(\s*\[\s*1\s*,\s*"((?:[^"\\]|\\.)*)"\s*\]\s*\)/g
  let m, out = ''
  while ((m = re.exec(html)) !== null) {
    try {
      out += JSON.parse('"' + m[1] + '"')
    } catch {}
  }
  return out
}

/**
 * open the link to a patreon page and search the HTML for a JSON object key ("pageBootstrap" by default)
 * decodes and returns the value associated with the first match
 */
export async function extractDataFromPage(page, url, object='pageBootstrap') {
  const res = await page.goto(url)
  if (res?.status() !== 200) {
    throw new Error(`Failed to extract data: response code ${res?.status()} loading ${url}`)
  }

  const body = (await res.body()).toString('utf8')
  for (const v of candidates(body)) return v                // plain inline <script>
  for (const v of candidates(flightPayload(body))) return v // escaped inside flight data
}
/* ---- ^^  end parsing logic  ^^ ---- */
