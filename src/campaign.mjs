import { extractDataFromPage } from './extract.mjs'

/** Resolve a creator's numeric campaign id from their patreon.com/<slug> page. */
export async function resolveCampaignId(page, slug) {
  const clean = String(slug).trim().replace(/^.*patreon\.com\//i, '').replace(/\/.*$/, '')

  const data = await extractDataFromPage(page, `https://www.patreon.com/${clean}/posts`)
  if (!data) {
    throw new Error(`Could not parse page data on patreon.com/${clean}/posts`)
  }

  const found = data.campaign?.data?.id;
  if (!found) {
    throw new Error(`Could not find a campaign id on patreon.com/${clean}/posts`)
  }

  return { slug: clean, campaignId: found, title: data.campaign?.data?.attributes?.name }
}
