import fetch from 'node-fetch'
import fs from 'fs-extra'
import html2text from 'html2plaintext'
import { isGreetingText, isPreambleText } from './page-extract.mjs'

export async function hnget(q, { refresh = false } = {}) {
	const cache = `cache/hn/${q}.json`
	if (!refresh && await fs.exists(cache)) {
		return fs.readJson(cache)
	}
	const res = await fetch(`https://hacker-news.firebaseio.com/v0/${q}.json`)
	if (!res.ok) {
		throw new Error(`HTTP error: ${res.status} for ${q}`)
	}
	const ret = await res.json()
	await fs.writeJson(cache, ret)
	return ret
}

export async function getitem(itemid, options) {
	return await hnget(`item/${itemid}`, options)
}

export function isWithdrawnTitle(title) {
	const text = String(title || '').trim()
	return /^(?:\*\*(?:incorrect|retracted|withdrawn)\*\*|\[(?:incorrect|retracted|withdrawn)\])(?:\s|:|$)/i.test(text)
		|| /^<(s|strike|del)>[^<]+<\/\1>$/i.test(text)
}

export function isPublishableStory(item) {
	return item?.type === 'story' && !item.deleted && !item.dead &&
		!!item.title?.trim() && !isWithdrawnTitle(item.title)
}

export function plainStoryTitle(title) {
	return String(title || '').replace(/(^|\s)\*\*([^*\s](?:[^*]*[^*\s])?)\*\*(?=\s|[.,!?;:]|$)/g, '$1$2')
}

// HN's own API has no date-range feeds, so ask its search backend (Algolia) for the
// most upvoted stories submitted during a UTC calendar year.
export async function topStoryIdsForYear(year, limit) {
	const start = Date.UTC(year, 0, 1) / 1000
	const end = Date.UTC(year + 1, 0, 1) / 1000
	const params = new URLSearchParams({
		tags: 'story',
		hitsPerPage: String(limit),
		numericFilters: `created_at_i>=${start},created_at_i<${end}`,
	})
	const res = await fetch(`https://hn.algolia.com/api/v1/search?${params}`)
	if (!res.ok) {
		throw new Error(`HTTP error: ${res.status} for top stories of ${year}`)
	}
	const { hits } = await res.json()
	return hits.map(hit => Number(hit.objectID))
}

function proseLength(text) {
	return text.replace(/https?:\/\/\S+/gi, '').trim().length
}

export function extractHnTextParts(htmlText, { skipBareUrls = false, skipQuotes = false, minLength = 0 } = {}) {
	if (typeof htmlText !== 'string' || !htmlText.trim()) return []
	const rawParts = htmlText
		.split(/<p>/i)
		.map(p => html2text(p).replace(/\s+/g, ' ').trim())
		.filter(p => {
			if (!p) return false
			if (skipQuotes && /^>/.test(p)) return false
			const prose = p.replace(/https?:\/\/\S+/gi, '').trim()
			if (!/[a-z0-9]/i.test(prose)) return false
			if (skipBareUrls && /https?:\/\/\S+/i.test(p) && prose.length < 25) return false
			if (isGreetingText(p)) return false
			return true
		})

	if (!rawParts.length) return []

	const isIncompleteLead = p => /[,:]\s*$/.test(p)

	const substantial = rawParts.filter(p => proseLength(p) >= 35 && !isPreambleText(p) && !isIncompleteLead(p))
	if (substantial.length) return substantial

	const longLead = rawParts.filter(p => proseLength(p) >= 45 && !isPreambleText(p))
	if (longLead.length) return longLead

	return rawParts.filter(p => proseLength(p) >= minLength && !isPreambleText(p) && !isIncompleteLead(p))
}
