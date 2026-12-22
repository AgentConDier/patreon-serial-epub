/* Helper function to throw an error if op is missing data */
function requireParam(param, op) {
  if (!op.hasOwnProperty(param)) {
    throw new Error(`Missing required parameter '${param}' for ${op.op} post-processing`)
  }
}

/**
 * Split a post into multiple chapters, by promoting matched lines to top-level headings
 * Parameters:
 * `expression` - string (regular expression) or array [regular expression, flags]. Evaluated per line, not on the whole text
 * `replacement` - modify the heading by doing a `replace(expression, replacement)` (optional)
 * `original_title` - integer; decide what to do with the original post title and the content before the first match. See below
 *   - 0 = keep (default)
 *   - 1 = replace, move first match to beginning of document
 *   - 2 = replace, copy first match to beginning (only the copy becomes a h1)
 */
function chaptersplit(text, op) {
  requireParam("expression", op)
  const original_title = op.original_title ?? 0
  let expression
  if (op.expression instanceof Array) {
    expression = RegExp(op.expression[0], op.expression[1].replaceAll("g",""))
  } else {
    expression = RegExp(op.expression, "g")
  }
  let parts = [[]]
  let headings = []
  for (let line of text.split("\n")) {
    if (line.match(expression) !== null) {
      if (op.replacement) {
        line = line.replace(expression, op.replacement)
      }
      parts.push([])
      headings.push(line)
      continue
    }
    parts[parts.length-1].push(line)
  }

  if (headings.length < 1) {
    console.log(`Warning: ${op.op} expression ${expression} did not match anything`)
    return text
  }

  const promote = (s) => s.replace(/^#*\s*/, "# ")
  function removeH1(a) {
    if (a.length < 1) return a
    if (a[0].match(/^#\s/) !== null) a.shift()
    return a
  }
  function flatPush(array, e) {
    if (e instanceof Array) array.push(...e)
    else array.push(e)
  }
  function interleave(a, b) {
    const out = []
    const max = Math.max(a.length, b.length)
    for (let i = 0; i < max; i++) {
      if (i < a.length) flatPush(out, a[i])
      if (i < b.length) flatPush(out, b[i])
    }
    return out
  }

  let out
  switch (original_title) {
    case 0:
      out = interleave(parts, headings.map(promote))
      break
    case 1:
      headings = headings.map(promote)
      out = [headings[0], ...removeH1(parts[0]), ...interleave(parts.slice(1), headings.slice(1))]
      break
    case 2:
      const promoted = headings.map(promote)
      headings = [promoted[0], headings[0], ...promoted.slice(1)]
      removeH1(parts[0])
      out = interleave(headings, parts)
      break
    default:
      throw new Error(`${op.op}: bad original_title value (expected 0, 1 or 2)`)
  }
  return out.join("\n")
}

/**
 * Insert additional text before the specified line number
 * Parameters:
 * `line` - integer (line number), default 1 (= right after the chapter heading)
 * `content` - string (text to insert)
 */
function insert(text, op) {
  requireParam("content", op)
  const line = op.line ?? 1
  text = text.split("\n")
  return [...text.slice(0, line), op.content, ...text.slice(line)].join("\n")
}

const operations = {
  chaptersplit,
  insert,
}

export function applyPostprocessing(text, ops) {
  for (const op of ops) {
    if (!op.op) {
      throw new Error(`Bad postProcessing definition: ${op}`)
    }
    const fun = operations[op.op]
    if (!fun) {
      throw new Error(`Unknown postProcessing operation '${op.op}'`)
    }
    text = fun(text, op)
  }
  return text
}
