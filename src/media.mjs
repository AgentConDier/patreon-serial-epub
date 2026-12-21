import { writeFileSync, readdirSync, renameSync, existsSync, mkdirSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { join, basename } from 'node:path'
import { MEDIA_DIR } from './paths.mjs'

const ALLOWED_EXTENSIONS = {
  "image/png": "png",
  "image/jpeg": "jpg",
}

/**
 * Thanks, deepSeek
 **/
function parseContentDisposition(header) {
  if (!header) return null

  // Split on ';' but not inside quoted strings (filenames may contain ';')
  const parts = []
  let buf = '', inQuotes = false
  for (let i = 0; i < header.length; i++) {
    const ch = header[i]
    if (ch === '"' && header[i - 1] !== '\\') {
      inQuotes = !inQuotes
      buf += ch
    } else if (ch === ';' && !inQuotes) {
      parts.push(buf)
      buf = ''
    } else {
      buf += ch
    }
  }
  parts.push(buf)

  const type = parts.shift().trim().toLowerCase()

  const params = {}
  for (const part of parts) {
    const eq = part.indexOf('=')
    if (eq === -1) continue
    const key = part.slice(0, eq).trim().toLowerCase()
    let val = part.slice(eq + 1).trim()
    if (val.length >= 2 && val.startsWith('"') && val.endsWith('"')) {
      val = val.slice(1, -1).replace(/\\(.)/g, '$1') // undo quoted-pair
    }
    params[key] = val
  }

  let filename = null

  if (params['filename*']) {
    const m = /^([^']*)'([^']*)'(.*)$/.exec(params['filename*'])
    if (m) {
      const [, charset, , encoded] = m
      try {
        if (/^iso-8859-1$/i.test(charset)) {
          // decodeURIComponent only understands UTF-8
          filename = encoded.replace(/%([0-9a-f]{2})/gi,
            (_, h) => String.fromCharCode(parseInt(h, 16)))
        } else {
          filename = decodeURIComponent(encoded)
        }
      } catch {
        filename = null // malformed percent-encoding; fall through
      }
    }
  }

  if (!filename && params.filename) {
    filename = params.filename
  }

  return filename
  //return { type, filename }
}

/**
 * Return the path of the image file if it exists, null otherwise
 **/
export function imageLookup(name) {
  const extensions = Object.values(ALLOWED_EXTENSIONS)
  const dirPath = join(MEDIA_DIR, name)
  if (!existsSync(dirPath)) return null
  const matches = readdirSync(dirPath).filter(f => extensions.includes(f.split(".").pop()))
  if (matches.length < 1) {
    return null
  } else if (matches.length > 1) {
    throw new Error(`More than file for media ${name}: ${matches.join(", ")}`)
  } else {
    return join(dirPath, matches[0])
  }
}

/**
 * Helper function to download media images
 **/
export async function downloadImage(page, url, name) {
  const ua = await page.evaluate("navigator.userAgent")
  const resp = await page.request.get(url, {"headers": {
    "User-Agent": ua,
    "Accept": "image/png,image/jpeg",
  }})
  if (!resp.ok()) throw new Error(`HTTP ${resp.status()}`)
  const headers = resp.headers()
  let type = headers["content-type"]
  if (!type)
    throw new Error(`Missing Content-Type header`)
  type = type.split(";", 1)[0]
  const ext = ALLOWED_EXTENSIONS[type]
  if (!ext) {
      throw new Error(`Unhandled image type: ${type}`)
  }
  try {
  mkdirSync(join(MEDIA_DIR, name))
  } catch (err) {
    if (err.code != 'EEXIST') {
      throw err
    }
  }
  let filename = parseContentDisposition(headers['content-disposition'])
  if (!filename || filename == "" || filename.startsWith(".")) {
    filename = image
  } else {
    filename = basename(filename)
  }
  if (!filename.endsWith(`.${ext}`)) {
    filename += `.${ext}`
  }
  const imagePath = join(MEDIA_DIR, name, filename)
  const tmpPath = `${imagePath}.tmp`
  writeFileSync(tmpPath, await resp.body())
  renameSync(tmpPath, imagePath)
  return imagePath
}


/* ---- vv  parsing logic, thanks again deepSeek  vv ---- */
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

function extractPageBootstrap(input) {
  for (const v of candidates(input)) return v                // plain inline <script>
  for (const v of candidates(flightPayload(input))) return v // escaped inside flight data
}
/* ---- ^^  end parsing logic  ^^ ---- */

/**
 * Fetch the post page HTML, and extract included media IDs
 * returns an Object<int, string> mapping media IDs to their download URLs
 */
export async function extractMediaFromPost(page, postUrl) {
  const res = await page.goto(postUrl)
  if (res?.status() !== 200) {
    throw new Error(`Failed to extract media URLs: response code ${res?.status()} loading ${postUrl}`)
  }

  const body = (await res.body()).toString('utf8')
  const bootstrap = extractPageBootstrap(body)

  if (!bootstrap) {
    console.log("Failed to extract page data")
    return {}
  }

  const out = {}
  for (const i of bootstrap.post.included) {
    if (i.type !== "media") continue
    const url = i.attributes?.download_url
    if (!url) continue
    out[Number(i.id)] = url
  }
  return out
}
