/**
 * Interactive setup: pick the creator, pick the first post of the book,
 * name the book. Writes book.config.json so nothing has to be hand-edited.
 */
import { createInterface } from 'node:readline/promises'
import { launch, isLoggedIn } from './browser.mjs'
import { resolveCampaignId } from './campaign.mjs'
import { listPosts, getPost } from './posts.mjs'
import { DEFAULT_CONFIG, CONFIG_PATH, configExists, saveConfig } from './config.mjs'
import { apiGetAll } from './api.mjs'
import { main } from './cli.mjs'

const rl = createInterface({ input: process.stdin, output: process.stdout })
const ask = async (q, fallback = '') => {
  const a = (await rl.question(fallback ? `${q} [${fallback}] ` : `${q} `)).trim()
  return a || fallback
}

async function pickCollection(page, campaignId) {
  console.log('\nStep 2 of 3 — pick a book')
  const collections = await apiGetAll(page, `/api/collection?filter%5Bcampaign_id%5D=${campaignId}`)
  if (!collections || collections.length < 1) {
    console.log("No collections found, falling back to anchor post selection")
    return
  }
  console.log('The following collections are available. Pick one by entering its number.\n')
  collections.forEach((c, i) => {
    console.log(`  ${String(i + 1).padStart(2)}) ${c.attributes.title}\t${c.attributes.num_posts} post${c.attributes.num_posts==1?"":"s"}, last updated ${c.attributes.edited_at.split("T")[0]}`)
  })
  console.log("   a) None of the above, pick an anchor post and filter manually")

  let collection = null
  while (!collection) {
    const pick = await ask(`Pick a collection [1-${collections.length},a]: `)
    if (/^a/i.test(pick)) return
    collection = collections[Number(pick) - 1]
    if (!collection) console.log('  Not a valid number.')
  }
  return collection
}

async function pickAnchorPost(page, campaignId) {
  console.log('\nStep 2 of 3 — pick anchor post')
  console.log('Recent posts, newest first. Find the FIRST post of the book you want')
  console.log('(usually a prologue or "Chapter 1") and enter its number.')
  console.log('Unless you define a filter, the anchor and all posts published after it')
  console.log('will be added to the ebook.\n')

  const posts = await listPosts(page, campaignId, { max: 40 })
  posts.forEach((p, i) => {
    const lock = p.canView ? '' : '  [locked — your tier cannot read this]'
    console.log(`  ${String(i + 1).padStart(2)}) ${p.publishedAt.slice(0, 10)}  ${p.title}${lock}`)
  })

  let anchor = null
  while (!anchor) {
    let pick = await ask(`\nFirst post of the book [1-${posts.length}], or a post id or url:`)
    pick = pick.replace(/^(?:(?:https:\/\/)?www\.)?patreon\.com\/\w+\/posts\/[-\w]+-([0-9]+)$/, "$1")
    anchor = posts[Number(pick) - 1]
    if (!anchor) anchor = posts.filter(p => p.id == pick)[0]
    if (!anchor && /^[0-9]+$/.test(pick)) {
      try {
        anchor = await getPost(page, pick)
      } catch (err) {
        console.log(`Failed to look up postId ${pick}: ${err.message}`)
      }
    }
    if (!anchor) console.log('  Not a valid number.')
  }
  console.log(`  Starting at: ${anchor.title}`)
  return anchor
}

await main(async () => {
  if (!process.stdin.isTTY) {
    console.error('\nRun `npm run init` directly in a terminal — it asks questions.\n')
    process.exit(1)
  }


  if (configExists()) {
    const go = await ask(`${CONFIG_PATH} already exists. Overwrite? (y/N)`, 'N')
    if (!/^y/i.test(go)) {
      console.log('Left it alone.')
      rl.close()
      process.exit(0)
    }
  }

  const ctx = await launch(true)
  const page = ctx.pages()[0] ?? (await ctx.newPage())

  if (!(await isLoggedIn(page))) {
    console.error('\nNot logged into Patreon yet. Run this first:\n\n  npm run login\n')
    await ctx.close()
    rl.close()
    process.exit(1)
  }

  console.log('\nStep 1 of 3 — which creator?')
  console.log('Paste the creator\'s Patreon URL or just the name from it')
  console.log('(for patreon.com/dinniman, either the full URL or "dinniman").\n')

  let campaign = null
  while (!campaign) {
    const slug = await ask('Creator:')
    if (!slug) continue
    try {
      campaign = await resolveCampaignId(page, slug)
      console.log(`  Found: ${campaign.title} (campaign ${campaign.campaignId})`)
    } catch (err) {
      console.log(`  ${err.message}`)
    }
  }

  let collection = await pickCollection(page, campaign.campaignId)

  let anchor = null
  if (!collection) {
    anchor = await pickAnchorPost(page, campaign.campaignId)
  }

  console.log('\nStep 3 of 3 — book details')
  const title = await ask('Book title:', collection?.attributes.title || anchor.title)
  const author = await ask('Author:', campaign.title)
  const outputName = await ask(
    'Output filename (no extension):',
    title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'book',
  )

  const cfg = {
    ...DEFAULT_CONFIG,
    creatorSlug: campaign.slug,
    campaignId: campaign.campaignId,
    title,
    author,
    outputName,
  }
  if (collection) {
    cfg.collectionUrl = `https://patreon.com/collection/${collection.id}`
  } else {
    cfg.anchorPostId = anchor.id
  }
  saveConfig(cfg)

  console.log(`\nSaved ${CONFIG_PATH}.`)
  console.log('\nNow run:\n\n  npm run update\n\nThat downloads the chapters and builds the epub in out/.')
  console.log('Run it again any time new chapters are posted.\n')

  await ctx.close()
  rl.close()
})
