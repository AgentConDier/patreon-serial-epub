import { writeFileSync, readdirSync, renameSync, existsSync, mkdirSync } from 'node:fs'
import { join, basename } from 'node:path'
import { MEDIA_DIR } from './paths.mjs'
import { extractDataFromPage } from './extract.mjs'

const ALLOWED_EXTENSIONS = {
  "image/png": "png",
  "image/jpeg": "jpg",
}

/**
 * parses HTTP content-disposition header values, returns the filename
 * written by deepSeek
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

/**
 * get media IDs included in a post by extracting them from the post page HTML
 * returns an Object<int, string> mapping media IDs to their download URLs
 */
export async function extractMediaFromPost(page, postUrl) {
  const bootstrap = await extractDataFromPage(page, postUrl)

  if (!bootstrap) {
    console.log(`Failed to extract page data from ${postUrl}`)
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
