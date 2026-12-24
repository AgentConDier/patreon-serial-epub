import { execFileSync } from 'node:child_process'
import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
  existsSync,
  readdirSync,
  rmSync,
} from 'node:fs'
import { join, basename, relative } from 'node:path'
import { launch, isLoggedIn } from './browser.mjs'
import { apiGet } from './api.mjs'
import { imageLookup, downloadImage, extractMediaFromPost } from './media.mjs'
import { listPosts, listCollection } from './posts.mjs'
import { loadConfig } from './config.mjs'
import { docToMarkdown } from './richtext.mjs'
import { applyPostprocessing } from './postprocess.mjs'
import { RAW_DIR, CH_DIR, MEDIA_DIR } from './paths.mjs'
import { main } from './cli.mjs'

/* Use a downscaled version of the cover image instead of the original, if its largest dimension exceeds the threshold */
const ALTERNATE_COVER_THRESHOLD = 2000
const ALTERNATE_COVER = "default_large"

const slug = (s) =>
  s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60)

/** Story posts from the anchor forward, oldest first. */
function selectPosts(all, anchor, cfg) {
  const include = new RegExp(cfg.include, 'i')
  const exclude = new RegExp(cfg.exclude, 'i')
  const extra = new Set(cfg.extraPostIds ?? [])
  const skip = new Set(cfg.skipPostIds ?? [])

  return all
    .filter((p) => p.publishedAt >= anchor.publishedAt)
    .filter((p) => !skip.has(p.id))
    .filter((p) => extra.has(p.id) || (include.test(p.title) && !exclude.test(p.title)))
    // Ties broken by id so ordering never depends on the order the API replied in.
    .sort((a, b) => a.publishedAt.localeCompare(b.publishedAt) || a.id.localeCompare(b.id))
}

/** The book as the title filters see it in the creator's feed. */
async function feedPosts(page, cfg) {
  const all = await listPosts(page, cfg.campaignId, { max: 400 })
  const anchor = all.find((p) => p.id === cfg.anchorPostId)
  if (!anchor) {
    throw new Error(
      `Could not find the starting post (id ${cfg.anchorPostId}) in this creator's feed.\n` +
        'It may have been deleted, or the config may point at the wrong creator.\n' +
        'Re-run:  npm run init',
    )
  }

  const selected = selectPosts(all, anchor, cfg)
  console.log(`${selected.length} story post(s) from ${anchor.publishedAt.slice(0, 10)} onward.`)
  return selected
}

/**
 * The book as a creator's collection defines it. The collection already says
 * which posts belong, so the anchor and title filters don't apply; the
 * extraPostIds / skipPostIds overrides still do.
 */
async function collectionPosts(page, cfg) {
  const skip = new Set(cfg.skipPostIds ?? [])
  const selected = (await listCollection(page, cfg)).filter((p) => !skip.has(p.id))
  const added = selected.filter((p) => p.extra).length
  console.log(
    `${selected.length} post(s) from collection ${cfg.collectionId}, in ${cfg.collectionOrder} order` +
      (added ? ` (${added} added from extraPostIds).` : '.'),
  )
  return selected
}

/** Cached post body -> markdown, with chapter breaks promoted to headings. */
function toMarkdown(raw) {
  // Current posts carry ProseMirror JSON; older ones carry HTML.
  const source = raw.doc
    ? docToMarkdown(raw.doc)
    : execFileSync('pandoc', ['-f', 'html', '-t', 'markdown_strict', '--wrap=none'], {
        input: raw.html ?? '',
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
      })

  const body = source
    .split('\n')
    .map((line) => {
      const bare = line.trim().replace(/^\*+|\*+$/g, '').trim()
      const isBreak = /^(prologue|epilogue|interlude(\s+\w+)?|chapter\s+[\w-]+)[.:]?$/i.test(bare)
      return isBreak ? `\n## ${bare}\n` : line
    })
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()

  let images = []
  if (raw.images) {
    for (const i of raw.images) {
      images.push(`![${basename(i)}](${join(MEDIA_DIR,i)})\n`)
    }
  }

  return `# ${raw.title}\n${images.join("")}\n${body}\n`
}

async function fetchCover(page, cfg) {
  if (cfg.collectionId) {
    const collection = await apiGet(
      page,
      `/api/collection/${cfg.collectionId}?include=cover_media&json-api-version=1.0&json-api-use-default-includes=false`,
    )
    const attrs = collection.data?.attributes ?? {}
    const thumbnail = attrs.thumbnail
    const media_id = collection.data?.relationships?.cover_media?.data?.id ?? null
    if (thumbnail) {
      let cover_url
      if (Math.max(thumbnail.width, thumbnail.height) > ALTERNATE_COVER_THRESHOLD) {
        cover_url = thumbnail[ALTERNATE_COVER]
        if (!cover_url) {
          const choices = Object.keys(thumbnail).filter(k => !(k=="width"||k=="height"))
          throw new Error(`${ALTERNATE_COVER} cover image not available. Use one of: ${choices.join(", ")}`)
        }
      } else {
        cover_url = thumbnail.original
      }
      const cover_prefix = `cover${cfg.collectionId}_${media_id ?? "thumbnail"}`
      if (!imageLookup(cover_prefix)) {
        await downloadImage(page, cover_url, cover_prefix)
        console.log("Downloaded new cover image " + (media_id?`(mediaId ${media_id})`:"(collection thumbnail)"))
        // Clean up any other, now outdated covers for this collection
        const old_covers = readdirSync(MEDIA_DIR).filter(
          (f) => f.startsWith(`cover${cfg.collectionId}_`) && f != cover_prefix
        )
        for (const c of old_covers) {
          rmSync(join(MEDIA_DIR, c), {"recursive": true})
        }
      }
      return
    } else {
      console.log(`No cover found for collectionId ${cfg.collectionId}`)
    }
  }

  // If this is not a collection, or the collection didn't have an image, fall back to campaign thumbnail
  const cover_prefix = `cover${cfg.campaignId}_avatar`
  if (imageLookup(cover_prefix)) return
  const campaign = await apiGet(
    page,
    `/api/campaigns/${cfg.campaignId}?include=avatar_photo_image_urls&json-api-version=1.0&json-api-use-default-includes=false`,
  )
  const avatar = campaign?.data.attributes?.avatar_photo_image_urls
  if (!avatar) {
    console.log(`Warning: no avatar image found for campaign ${cfg.campaignId}`)
    return
  }
  const avatar_url = avatar[ALTERNATE_COVER]
  if (!avatar_url) {
    const choices = Object.keys(avatar)
    throw new Error(`${ALTERNATE_COVER} avatar image not available. Use one of: ${choices.join(", ")}`)
  }
  await downloadImage(page, avatar_url, cover_prefix)
  console.log("Downloaded campaign avatar image")
}

await main(async () => {
  const cfg = loadConfig()
  mkdirSync(RAW_DIR, { recursive: true })
  mkdirSync(CH_DIR, { recursive: true })
  mkdirSync(MEDIA_DIR, { recursive: true })

  const ctx = await launch(true)
  try {
    const page = ctx.pages()[0] ?? (await ctx.newPage())
    if (!(await isLoggedIn(page))) {
      throw new Error('Not logged into Patreon. Run:  npm run login')
    }

    const selected = cfg.collectionId
      ? await collectionPosts(page, cfg)
      : await feedPosts(page, cfg)

    if (!cfg.skipCover) {
      await fetchCover(page, cfg)
    }

    let downloaded = 0
    let locked = 0
    let downloadedImages = 0
    for (const post of selected) {
      const rawPath = join(RAW_DIR, `${post.id}.json`)
      if (existsSync(rawPath)) continue

      if (!post.canView) {
        locked++
        console.log(`  skipped, your tier cannot read it: ${post.title}`)
        continue
      }

      const detail = await apiGet(
        page,
        `/api/posts/${post.id}?json-api-version=1.0&json-api-use-default-includes=false&include=%5B%5D` +
          `&fields%5Bpost%5D=title%2Ccontent%2Ccontent_json_string%2Cpublished_at%2Curl%2Cpost_type%2Cpost_metadata%2Cpost_file`,
      )
      const attrs = detail.data?.attributes ?? {}
      let doc = attrs.content_json_string ? JSON.parse(attrs.content_json_string) : null

      let images = null
      if (attrs.post_type == "image_file") { // only handles images attached to the post, images embedded in the text are not supported yet
        const media_ids = attrs.post_metadata?.image_order.map(mi => Number(mi)) ?? []
        let extracted_images = {}
        const post_file = attrs.post_file
        if (post_file) {
          extracted_images[post_file.media_id] = post_file.url
        }
        if (media_ids.filter(mi => !extracted_images.hasOwnProperty(mi)).length > 0) {
          console.log(`Downloading HTML page to extract media info for post ${post.id} ${attrs.title}`)
          let additional_images
          try {
            additional_images = await extractMediaFromPost(page, attrs.url)
          } catch (err) {
            additional_images = {}
            if (process.env.PSE_DEBUG) {
              console.error(err)
            } else {
              console.log(`Failed with ${err.message}`)
            }
          }
          Object.assign(extracted_images, additional_images)
        }
        images = []
        for (const mi of media_ids) {
          if (!extracted_images.hasOwnProperty(mi)) {
            console.log(`Warning: Missing image URL for mediaId ${mi}; extraction failed`)
            continue
          }
          const imageName = `${post.id}_${mi}`
          try {
            let imagePath = imageLookup(imageName)
            if (!imagePath) {
              imagePath = await downloadImage(page, extracted_images[mi], imageName)
              downloadedImages++
            }
            images.push(relative(MEDIA_DIR, imagePath))
          } catch (error) {
            console.log(`Warning: Failed to download image with mediaId ${mi}. It will be missing!\nCaused by: ${error}`)
          }
        }
      }

      if (!doc && !attrs.content && (!images || images.length < 1)) {
        console.log(`  skipped, no text in the post: ${post.title}`)
        continue
      }

      // Written to a temp file first so an interrupted run never leaves a
      // half-written post that later runs would treat as already downloaded.
      const tmpPath = `${rawPath}.tmp`
      writeFileSync(
        tmpPath,
        JSON.stringify(
          {
            id: post.id,
            title: attrs.title,
            publishedAt: attrs.published_at,
            url: attrs.url,
            doc,
            html: attrs.content ?? null,
            images,
          },
          null,
          2,
        ),
      )
      renameSync(tmpPath, rawPath)
      downloaded++
      console.log(`  downloaded: ${post.title}`)
      await page.waitForTimeout(1200) // stay gentle on the API
    }

    // Regenerate every chapter file from cache so numbering stays consistent.
    const rendered = []
    let n = 0
    for (const post of selected) {
      const rawPath = join(RAW_DIR, `${post.id}.json`)
      if (!existsSync(rawPath)) continue
      const raw = JSON.parse(readFileSync(rawPath, 'utf8'))
      let md = toMarkdown(raw)
      if (cfg.postprocess) {
        md = applyPostprocessing(md, cfg.postprocess.all ?? [])
        md = applyPostprocessing(md, cfg.postprocess[String(post.id)] ?? [])
      }
      n++
      rendered.push({
        name: `${String(n).padStart(3, '0')}-${slug(raw.title)}.md`,
        text: md,
      })
    }

    // Only clear the old files once every new one has been produced successfully.
    for (const f of readdirSync(CH_DIR)) rmSync(join(CH_DIR, f))
    for (const { name, text } of rendered) writeFileSync(join(CH_DIR, name), text)

    console.log(`${downloaded} new post(s) and ${downloadedImages} new image(s) downloaded; ${rendered.length} section(s) ready.`)
    if (locked) console.log(`${locked} post(s) skipped — your membership tier cannot read them.`)
  } finally {
    await ctx.close()
  }
})
