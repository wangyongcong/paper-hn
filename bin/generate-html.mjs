import {hnget, getitem, topStoryIdsForYear, extractHnTextParts, isWithdrawnTitle, isPublishableStory, plainStoryTitle} from '../lib/hn.mjs'
import {
	page_info,
	fetchImage,
	probeImageDimensions,
	isBadImageUrl,
	isSuitableImageDims,
	isSuitableStoryImage,
} from '../lib/page-extract.mjs'
import pug from 'pug'
import cheerio from 'cheerio'
import fs from 'fs-extra'
import path from 'path'
import {fileURLToPath} from 'url'
import psl from 'psl'
import sharp from 'sharp'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const STORIES_PER_EDITION = 30
const STATIC_ASSETS = [
	'favicon.svg',
	'favicon.png',
	'apple-touch-icon.png',
	'assets/modern-screenshot.js',
	'assets/screenshot.js',
]

async function copyStaticAssets(outDir) {
	const resolvedOut = path.resolve(outDir)
	for (const asset of STATIC_ASSETS) {
		const src = path.join(REPO_ROOT, asset)
		const dst = path.join(resolvedOut, asset)
		if (src === dst) continue
		if (await fs.exists(src)) {
			await fs.copy(src, dst)
		}
	}
}

function isValidDateKey(value) {
	if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
	const date = new Date(`${value}T12:00:00Z`)
	return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value
}

function parseArgs(argv) {
	const opts = {
		outDir: '.',
		refresh: process.env.REFRESH === '1' || process.env.REFRESH === 'true',
		rebuild: false,
		reextract: false,
		date: null,
		from: null,
		to: null,
		days: null,
		annual: null,
		feed: 'topstories',
	}
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i]
		if (arg === '--refresh') {
			opts.refresh = true
		} else if (arg === '--rebuild') {
			opts.rebuild = true
		} else if (arg === '--reextract') {
			opts.reextract = true
			opts.rebuild = true
		} else if (arg === '--out' && argv[i + 1]) {
			opts.outDir = argv[++i]
		} else if (arg === '--date' && argv[i + 1]) {
			opts.date = argv[++i]
		} else if (arg === '--from' && argv[i + 1]) {
			opts.from = argv[++i]
		} else if (arg === '--to' && argv[i + 1]) {
			opts.to = argv[++i]
		} else if (arg === '--days' && argv[i + 1]) {
			const rawDays = argv[++i]
			const parsed = Number.parseInt(rawDays, 10)
			if (!/^\d+$/.test(rawDays) || !Number.isInteger(parsed) || parsed < 1) {
				throw new Error(`Invalid --days "${rawDays}". Expected a positive integer.`)
			}
			opts.days = parsed
		} else if (arg === '--annual' && argv[i + 1]) {
			opts.annual = argv[++i]
		} else if (arg === '--feed' && argv[i + 1]) {
			opts.feed = argv[++i]
		}
	}
	for (const flag of ['date', 'from', 'to']) {
		if (opts[flag] && !isValidDateKey(opts[flag])) {
			throw new Error(`Invalid --${flag} "${opts[flag]}". Expected YYYY-MM-DD.`)
		}
	}
	if (opts.annual) {
		const lastFullYear = new Date().getUTCFullYear() - 1
		if (!/^\d{4}$/.test(opts.annual) || Number(opts.annual) < 2007 || Number(opts.annual) > lastFullYear) {
			throw new Error(`Invalid --annual "${opts.annual}". Expected a completed year from 2007 to ${lastFullYear}.`)
		}
		if (opts.date || opts.from || opts.to || opts.days) {
			throw new Error('Cannot combine --annual with --date, --from, --to, or --days.')
		}
	}
	if (opts.date && (opts.from || opts.to || opts.days)) {
		throw new Error('Cannot combine --date with --from, --to, or --days.')
	}
	if (opts.days && (opts.from || opts.to)) {
		throw new Error('Cannot combine --days with --from or --to.')
	}
	if (opts.from && opts.to && opts.from > opts.to) {
		throw new Error(`Invalid date range: --from (${opts.from}) is after --to (${opts.to}).`)
	}
	return opts
}

function formatDateKey(date) {
	return date.toISOString().slice(0, 10)
}

function shiftDateKey(dateKey, deltaDays) {
	const d = new Date(`${dateKey}T12:00:00Z`)
	d.setUTCDate(d.getUTCDate() + deltaDays)
	return formatDateKey(d)
}

function shortenExcerpt(paragraph, limit = 210) {
	if (paragraph.length <= limit) return paragraph

	const slice = paragraph.slice(0, limit + 1)
	const rx = /[.!?][)"”’'\]]*(?=\s|$)/g
	let bestEnd = -1
	let match
	while ((match = rx.exec(slice)) !== null) {
		const end = match.index + match[0].length
		if (end < 55 || end > limit) continue
		const candidate = paragraph.slice(0, end)
		const openParens = (candidate.match(/\(/g) || []).length
		const closeParens = (candidate.match(/\)/g) || []).length
		if (openParens === closeParens) {
			bestEnd = end
		}
	}
	if (bestEnd > 0) return paragraph.slice(0, bestEnd)

	let cut = paragraph.slice(0, limit).replace(/\s+\S*$/u, '').trimEnd()
	if ((cut.match(/\(/g) || []).length > (cut.match(/\)/g) || []).length) {
		cut = cut.replace(/\s*\([^)]*$/, '').trimEnd()
	}
	return cut.replace(/[,;:\-–—(]+$/, '').trimEnd() + '…'
}

async function collectEditions(outDir, extraDates = []) {
	const editionSet = new Set(extraDates.filter(Boolean))
	const manifestPath = path.join(outDir, 'editions.json')
	if (await fs.exists(manifestPath)) {
		try {
			const existing = await fs.readJson(manifestPath)
			const list = Array.isArray(existing) ? existing : existing?.editions
			if (Array.isArray(list)) {
				for (const item of list) {
					if (typeof item === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(item)) {
						editionSet.add(item)
					}
				}
			}
		} catch (error) {
			console.warn(`Could not read ${manifestPath}: ${error.message}`)
		}
	}

	const editionsDir = path.join(outDir, 'editions')
	if (await fs.exists(editionsDir)) {
		for (const file of await fs.readdir(editionsDir)) {
			const match = file.match(/^(\d{4}-\d{2}-\d{2})\.html$/)
			if (match) editionSet.add(match[1])
		}
	}

	const dataDir = path.join(outDir, 'data')
	if (await fs.exists(dataDir)) {
		for (const file of await fs.readdir(dataDir)) {
			const match = file.match(/^(\d{4}-\d{2}-\d{2})\.json$/)
			if (match) editionSet.add(match[1])
		}
	}

	return [...editionSet].sort()
}

// Annual editions live beside the dailies as editions/YYYY.html but are listed separately,
// so they never become the "latest" edition or a stop in the daily Prev / Next order.
async function collectAnnuals(outDir) {
	const editionsDir = path.join(outDir, 'editions')
	if (!await fs.exists(editionsDir)) return []
	return (await fs.readdir(editionsDir))
		.map(file => file.match(/^(\d{4})\.html$/)?.[1])
		.filter(Boolean)
		.sort()
}

async function writeManifest(outDir, editions, annuals) {
	await fs.writeJson(path.join(outDir, 'editions.json'), {
		latest: editions[editions.length - 1],
		editions,
		annuals,
	}, { spaces: 2 })
}

function serializeStoryForSnapshot(story) {
	const out = {
		id: story.id,
		title: story.title,
		url: story.url,
		domain: story.domain || '',
	}
	if (Number.isInteger(story.descendants) && story.descendants >= 0) {
		out.descendants = story.descendants
	}
	if (Number.isInteger(story.time)) {
		out.time = story.time
	}
	const paragraph = typeof story.paragraph === 'string' ? story.paragraph.trim() : ''
	if (paragraph) {
		out.paragraph = paragraph
	}
	const deck = typeof story.deck === 'string' ? story.deck.trim() : ''
	if (deck) {
		out.deck = deck
	}
	const bodyParagraphs = Array.isArray(story.bodyParagraphs)
		? story.bodyParagraphs.map(p => (typeof p === 'string' ? p.trim() : '')).filter(Boolean)
		: []
	if (bodyParagraphs.length) {
		out.bodyParagraphs = bodyParagraphs
	} else if (Array.isArray(story.leadParagraphs) && story.leadParagraphs.length) {
		out.leadParagraphs = story.leadParagraphs.map(p => (typeof p === 'string' ? p.trim() : '')).filter(Boolean)
	}
	if (typeof story.commentBy === 'string' && story.commentBy.trim()) {
		out.commentBy = story.commentBy.trim()
		if (Number.isInteger(story.commentId) && story.commentId > 0) {
			out.commentId = story.commentId
		}
	}
	if (story.image) {
		out.image = story.image
		if (Number.isInteger(story.imageWidth) && story.imageWidth > 0) {
			out.imageWidth = story.imageWidth
		}
		if (Number.isInteger(story.imageHeight) && story.imageHeight > 0) {
			out.imageHeight = story.imageHeight
		}
		if (story.savedImage) out.savedImage = story.savedImage
	}
	return out
}

function normalizeImageKey(imageUrl) {
	if (typeof imageUrl !== 'string') return ''
	const trimmed = imageUrl.trim()
	if (!trimmed) return ''
	try {
		const parsed = new URL(trimmed)
		parsed.hash = ''
		return parsed.toString()
	} catch {
		return trimmed.split('#')[0]
	}
}

function parseExternalUrl(rawUrl) {
	if (typeof rawUrl !== 'string') return null
	const trimmed = rawUrl.trim()
	if (!trimmed) return null
	try {
		const parsed = new URL(trimmed)
		if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
		return { url: trimmed, parsed }
	} catch {
		return null
	}
}

async function fetchTopHnComment(story, hnOpts) {
	if (!Number.isInteger(story?.id) || story.id <= 0) return null
	let kids = Array.isArray(story.kids) ? story.kids : null
	if (!kids) {
		try {
			const item = await getitem(story.id, hnOpts)
			kids = Array.isArray(item?.kids) ? item.kids : []
		} catch {
			return null
		}
	}
	for (const kidId of kids.slice(0, 8)) {
		try {
			const comment = await getitem(kidId, hnOpts)
			if (!comment || comment.deleted || comment.dead || !comment.text || !comment.by) continue
			const chosen = extractHnTextParts(comment.text, { skipBareUrls: true, skipQuotes: true, minLength: 25 })
			if (chosen.length) {
				return {
					id: comment.id,
					by: comment.by,
					paragraphs: chosen.slice(0, 2),
				}
			}
		} catch {}
	}
	return null
}

function estimateTier3StackedHeight(story) {
	const rawTitle = String(story?.title || '').trim()
	const strippedTitle = rawTitle.replace(/^(?:Show HN|Ask HN|Tell HN|Launch HN)\s*:\s*/i, '').trim()
	const titleLines = Math.max(1, Math.ceil(strippedTitle.length / 30))
	const limit = story?.commentBy ? 115 : 150
	const excerpt = story?.paragraph ? shortenExcerpt(story.paragraph, limit) : ''
	const excerptLines = excerpt ? Math.ceil(excerpt.length / 38) : 0
	const commentExtra = story?.commentBy && excerpt ? 22 : 0
	return titleLines * 21 + 26 + (excerptLines ? excerptLines * 21 + 8 + commentExtra : 0)
}

async function resolveStoryImages(stories, { refresh = false } = {}) {
	const candidateLists = stories.map((story, idx) => {
		const rawList = Array.isArray(story._imageCandidates) && story._imageCandidates.length
			? story._imageCandidates
			: (story.image ? [{ url: story.image, width: story.imageWidth || null, height: story.imageHeight || null }] : [])
		return rawList.filter((cand) => {
			if (!cand || isBadImageUrl(cand.url)) return false
			if (Number.isInteger(cand.width) && cand.width > 0 && Number.isInteger(cand.height) && cand.height > 0) {
				return isSuitableImageDims(cand.width, cand.height, idx)
			}
			return true
		})
	})

	const probedDims = new Map()
	const initialProbeUrls = [...new Set(
		candidateLists
			.map(list => list[0])
			.filter(cand => cand && !(Number.isInteger(cand.width) && cand.width > 0 && Number.isInteger(cand.height) && cand.height > 0))
			.map(cand => cand.url),
	)]
	if (initialProbeUrls.length) {
		const entries = await Promise.all(initialProbeUrls.map(async (imageUrl) => {
			const dims = await probeImageDimensions(imageUrl, { refresh })
			return [imageUrl, dims]
		}))
		for (const [imageUrl, dims] of entries) {
			probedDims.set(imageUrl, dims)
		}
	}

	for (let idx = 0; idx < stories.length; idx++) {
		const story = stories[idx]
		const list = candidateLists[idx]
		let chosen = null

		for (const cand of list) {
			let width = Number.isInteger(cand.width) && cand.width > 0 ? cand.width : null
			let height = Number.isInteger(cand.height) && cand.height > 0 ? cand.height : null
			if (!width || !height) {
				if (!probedDims.has(cand.url)) {
					probedDims.set(cand.url, await probeImageDimensions(cand.url, { refresh }))
				}
				const dims = probedDims.get(cand.url)
				if (dims) {
					width = dims.width
					height = dims.height
				}
			}
			if (isSuitableStoryImage(cand.url, width, height, idx)) {
				chosen = { url: cand.url, width, height }
				break
			}
		}

		if (chosen) {
			story.image = chosen.url
			story.imageWidth = chosen.width
			story.imageHeight = chosen.height
		} else {
			story.image = false
			story.imageWidth = null
			story.imageHeight = null
		}
		delete story._imageCandidates
	}
}

async function fillMissingDigestsWithTopComments(stories, hnOpts) {
	const ensureTopComment = async (story) => {
		if (story.paragraph || (Array.isArray(story.bodyParagraphs) && story.bodyParagraphs.length)) return
		const topComment = await fetchTopHnComment(story, hnOpts)
		if (topComment) {
			story.paragraph = topComment.paragraphs[0]
			story.deck = ''
			story.bodyParagraphs = topComment.paragraphs
			story.commentBy = topComment.by
			story.commentId = topComment.id
			delete story.leadParagraphs
		}
	}

	// Track unique images identically to formatStoriesForRender so Tier 3 packing matches index.pug
	const seenImages = new Set()
	const hasUniqueImage = stories.map((story, idx) => {
		if (!isSuitableStoryImage(story.image, story.imageWidth, story.imageHeight, idx)) return false
		const key = normalizeImageKey(story.image)
		if (!key || seenImages.has(key)) return false
		seenImages.add(key)
		return true
	})

	// Tiers 1 & 2 (lead, co-lead, 3 featured stories) always require a digest
	for (const story of stories.slice(0, 5)) {
		await ensureTopComment(story)
	}

	// Mirror Tier 3 slot packing in index.pug so only Tier 3 stories get comment fallbacks
	// (Tier 4 News in Brief stories only render title + meta and never display a digest)
	const restPool = stories.slice(5)
	const minBriefs = restPool.length >= 14 ? 6 : 0
	const maxStandardSlots = 12
	const maxStackHeight = 350
	const maxStoriesPerStack = 3
	const stackDividerHeight = 26
	let packedSlotCount = 0
	const openStacks = []
	let usedCount = 0

	for (let i = 0; i < restPool.length; i++) {
		const remainingAfter = restPool.length - usedCount - 1
		const story = restPool[i]
		if (hasUniqueImage[i + 5]) {
			if (packedSlotCount >= maxStandardSlots) continue
			if (remainingAfter < minBriefs) break
			await ensureTopComment(story)
			packedSlotCount++
			usedCount++
		} else {
			if (remainingAfter < minBriefs) break
			const canJoinStack = openStacks.some(stack => stack.count < maxStoriesPerStack && (stack.height + stackDividerHeight + estimateTier3StackedHeight(story)) <= maxStackHeight)
			if (!canJoinStack && packedSlotCount >= maxStandardSlots) continue
			await ensureTopComment(story)
			const h = estimateTier3StackedHeight(story)
			const targetStack = openStacks.find(stack => stack.count < maxStoriesPerStack && (stack.height + stackDividerHeight + h) <= maxStackHeight)
			if (targetStack) {
				targetStack.count++
				targetStack.height += stackDividerHeight + h
				usedCount++
				if (targetStack.count >= maxStoriesPerStack || targetStack.height >= maxStackHeight - 65) {
					const idx = openStacks.indexOf(targetStack)
					if (idx >= 0) openStacks.splice(idx, 1)
				}
			} else if (packedSlotCount < maxStandardSlots) {
				const nextStack = { count: 1, height: h }
				packedSlotCount++
				usedCount++
				if (h < maxStackHeight - 65) openStacks.push(nextStack)
			}
		}
	}
}
function formatStoriesForRender(rawStories) {
	const seenImages = new Set()
	return rawStories.map((raw, index) => {
		const story = { ...raw, title: plainStoryTitle(raw.title) }
		if (story.image && !isSuitableStoryImage(story.image, story.imageWidth, story.imageHeight, index)) {
			story.image = false
			story.imageWidth = null
			story.imageHeight = null
		}
		const imageKey = normalizeImageKey(story.image)
		if (imageKey) {
			if (seenImages.has(imageKey)) {
				story.image = false
				story.imageWidth = null
				story.imageHeight = null
			} else {
				seenImages.add(imageKey)
			}
		}
		const paragraph = typeof story.paragraph === 'string' ? story.paragraph.trim() : ''
		const deck = typeof story.deck === 'string' ? story.deck.trim() : ''
		const bodyParagraphs = Array.isArray(story.bodyParagraphs)
			? story.bodyParagraphs.map(p => (typeof p === 'string' ? p.trim() : '')).filter(Boolean)
			: []
		const isComment = Boolean(story.commentBy)

		if (index === 0) {
			// Lead story (#1): build a newspaper standfirst + complete opening paragraph
			const leadParagraphs = []
			if (deck && bodyParagraphs.length) {
				story.deck = shortenExcerpt(deck, 180)
				leadParagraphs.push(shortenExcerpt(bodyParagraphs[0], 280))
				if (leadParagraphs[0].length < 130 && bodyParagraphs[1]) {
					leadParagraphs.push(shortenExcerpt(bodyParagraphs[1], 180))
				}
			} else if (Array.isArray(story.leadParagraphs) && story.leadParagraphs.length) {
				story.deck = deck ? shortenExcerpt(deck, 180) : ''
				for (const p of story.leadParagraphs) {
					const trimmed = typeof p === 'string' ? p.trim() : ''
					if (trimmed) leadParagraphs.push(shortenExcerpt(trimmed, isComment ? 320 : 360))
				}
			} else if (paragraph) {
				story.deck = ''
				leadParagraphs.push(shortenExcerpt(paragraph, isComment ? 320 : 360))
				if (leadParagraphs[0].length < 140 && bodyParagraphs[1]) {
					leadParagraphs.push(shortenExcerpt(bodyParagraphs[1], isComment ? 180 : 220))
				}
			} else {
				story.deck = ''
			}
			story.leadParagraphs = leadParagraphs
			story.paragraph = leadParagraphs[0] || paragraph || ''
		} else if (paragraph) {
			if (index === 1) {
				story.paragraph = shortenExcerpt(paragraph, isComment ? 220 : 260)
			} else if (index < 5) {
				story.paragraph = shortenExcerpt(paragraph, isComment ? 195 : 240)
			} else {
				story.paragraph = shortenExcerpt(paragraph, isComment ? 155 : 210)
			}
		} else {
			story.paragraph = ''
		}
		return story
	})
}

function serializeJobForSnapshot(job) {
	const out = {
		url: job.url,
		domain: job.domain || '',
		title1: job.title1 || '',
		title2: job.title2 || '',
	}
	if (Number.isInteger(job.id)) out.id = job.id
	if (job.title) out.title = job.title
	return out
}

function buildEditionSnapshot(editionKey, stories, jobs) {
	return {
		editionKey,
		generatedAt: new Date().toISOString(),
		stories: stories.map(serializeStoryForSnapshot),
		jobs: jobs.map(serializeJobForSnapshot),
	}
}

function parsePositiveInt(raw) {
	const n = Number.parseInt(String(raw ?? '').trim(), 10)
	return Number.isInteger(n) && n > 0 ? n : null
}

function extractStoryFromElement($, $el, isLead = false) {
	const $link = $el.find('.story-title .story-link').first()
	const rawTitle = $link.text().trim()
	const tag = $el.find('.story-meta .story-tag').first().text().trim()
	const title = tag && rawTitle && !new RegExp(`^${tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*:`, 'i').test(rawTitle)
		? `${tag}: ${rawTitle}`
		: rawTitle
	const url = $link.attr('href') || ''
	if (!title && !url) return null

	const $disc = $el.find('.story-meta .discussion').first()
	const idMatch = ($disc.attr('href') || '').match(/id=(\d+)/)
	const countMatch = $disc.text().match(/([\d,]+)\s+comments?/i)
	const $img = $el.find('.story-media img').first()
	const imgSrc = $img.attr('src') || ''
	const excerpts = $el.find('.story-excerpt').map((_, p) => $(p).text().trim()).get().filter(Boolean)
	const deck = isLead ? $el.find('.lead-deck').first().text().trim() : ''
	const $commentAuthor = $el.find('.story-comment-byline a').first()
	const commentBy = $commentAuthor.text().trim().replace(/^@/, '')
	const commentIdMatch = ($commentAuthor.attr('href') || '').match(/id=(\d+)/)

	return {
		id: idMatch ? Number(idMatch[1]) : 0,
		title,
		url,
		domain: $el.find('.story-meta .story-source').first().text().trim(),
		descendants: countMatch ? Number(countMatch[1].replace(/,/g, '')) : undefined,
		deck,
		leadParagraphs: isLead ? excerpts : [],
		paragraph: excerpts[0] || '',
		commentBy: commentBy || undefined,
		commentId: commentIdMatch ? Number(commentIdMatch[1]) : undefined,
		image: imgSrc || false,
		imageWidth: imgSrc ? parsePositiveInt($img.attr('width')) : null,
		imageHeight: imgSrc ? parsePositiveInt($img.attr('height')) : null,
	}
}

function extractEditionFromHtml(html) {
	const $ = cheerio.load(html)
	const stories = []
	const pushStory = ($el, isLead = false) => {
		const story = extractStoryFromElement($, $el, isLead)
		if (story) stories.push(story)
	}

	$('.band-banner .story-lead').each((_, el) => pushStory($(el), true))
	$('.band-banner .story-colead').each((_, el) => pushStory($(el)))
	$('.band-features .story-feature').each((_, el) => pushStory($(el)))
	$('.band-standard > *').each((_, slot) => {
		const $slot = $(slot)
		if ($slot.hasClass('story-stack')) {
			$slot.find('.story-stacked').each((_, st) => pushStory($(st)))
		} else {
			pushStory($slot)
		}
	})
	$('.briefs-grid .brief-item').each((_, el) => pushStory($(el)))

	const jobs = []
	$('.classifieds-box .job').each((_, el) => {
		const $el = $(el)
		const $a = $el.find('a').first()
		const url = $a.attr('href') || ''
		const title1 = $a.find('strong').first().text().trim()
		const fullTitle = $a.text().trim()
		const title2 = title1 && fullTitle.startsWith(title1) ? fullTitle.slice(title1.length).trim() : fullTitle
		const idMatch = url.match(/news\.ycombinator\.com\/item\?id=(\d+)/)
		jobs.push({
			id: idMatch ? Number(idMatch[1]) : undefined,
			url,
			domain: $el.find('code').first().text().trim(),
			title: [title1, title2].filter(Boolean).join(' '),
			title1,
			title2,
		})
	})

	return { stories, jobs }
}

function selectTargetEditions(availableEditions, opts) {
	if (!availableEditions.length) return []
	const latestKey = availableEditions[availableEditions.length - 1]
	if (opts.date) {
		return availableEditions.filter(key => key === opts.date)
	}
	if (opts.days) {
		const fromKey = shiftDateKey(latestKey, -(opts.days - 1))
		return availableEditions.filter(key => key >= fromKey && key <= latestKey)
	}
	if (opts.from || opts.to) {
		return availableEditions.filter(key => (!opts.from || key >= opts.from) && (!opts.to || key <= opts.to))
	}
	return [latestKey]
}

async function reextractSnapshotStories(stories, opts) {
	const updatedStories = []
	for (const raw of stories) {
		const story = { ...raw }
		const isHnItemUrl = typeof story.url === 'string' && /^https?:\/\/news\.ycombinator\.com\/item\?id=\d+/i.test(story.url)
		let recoveredFromHn = false
		let recoveredItemText = ''

		// An author may correct a withdrawn headline after the edition was saved.
		if (isWithdrawnTitle(story.title) && Number.isInteger(story.id) && story.id > 0) {
			const current = await getitem(story.id, { refresh: true })
			if (!isPublishableStory(current)) continue
			story.title = current.title
		}

		if ((isHnItemUrl || story.domain === 'news.ycombinator.com') && Number.isInteger(story.id) && story.id > 0) {
			try {
				const item = await getitem(story.id, { refresh: opts.refresh })
				const recoveredExternal = parseExternalUrl(item?.url)
				if (recoveredExternal) {
					story.url = recoveredExternal.url
					story.domain = psl.parse(recoveredExternal.parsed.hostname).domain || recoveredExternal.parsed.hostname.replace(/^www\./i, '')
					recoveredFromHn = true
					recoveredItemText = item.text || ''
				} else if (item && item.type === 'story' && !item.deleted && !item.dead) {
					const selfParts = extractHnTextParts(item.text, { skipBareUrls: true })
					story.paragraph = selfParts[0] || ''
					story.deck = ''
					story.bodyParagraphs = selfParts.slice(0, 3)
					delete story.leadParagraphs
					delete story.commentBy
					delete story.commentId
				}
			} catch (error) {
				console.warn(`Could not check HN item ${story.id}: ${error.message}`)
			}
		}

		const external = parseExternalUrl(story.url)
		if (external && !(story.domain === 'news.ycombinator.com' && !recoveredFromHn)) {
			story.url = external.url
			story.domain = psl.parse(external.parsed.hostname).domain || external.parsed.hostname.replace(/^www\./i, '')
			try {
				const info = await page_info(story.url)
				const hasExtractedText = Boolean(info.paragraph || (Array.isArray(info.paragraphs) && info.paragraphs.length))
				if (hasExtractedText) {
					story.paragraph = info.paragraph || ''
					story.deck = info.deck || ''
					story.bodyParagraphs = info.paragraphs || []
					delete story.leadParagraphs
					delete story.commentBy
					delete story.commentId
				} else if (recoveredFromHn) {
					const proseParts = extractHnTextParts(recoveredItemText, { skipBareUrls: true, minLength: 25 })
					story.paragraph = proseParts[0] || ''
					story.deck = ''
					story.bodyParagraphs = proseParts.slice(0, 3)
					delete story.leadParagraphs
					delete story.commentBy
					delete story.commentId
				}
				if (Array.isArray(info.imageCandidates) && info.imageCandidates.length) {
					story._imageCandidates = info.imageCandidates.map((cand) => {
						if (cand.url === story.image && !opts.refresh) {
							return {
								url: cand.url,
								width: cand.width || story.imageWidth || null,
								height: cand.height || story.imageHeight || null,
							}
						}
						return cand
					})
				}
				if (info.image) {
					if (info.image !== story.image) {
						story.imageWidth = info.imageWidth || null
						story.imageHeight = info.imageHeight || null
					} else {
						story.imageWidth = story.imageWidth || info.imageWidth || null
						story.imageHeight = story.imageHeight || info.imageHeight || null
					}
					story.image = info.image
				} else if (recoveredFromHn) {
					story.image = false
					story.imageWidth = null
					story.imageHeight = null
				}
			} catch (error) {
				console.warn(`Could not re-extract article preview for ${story.url}: ${error.message}`)
				if (recoveredFromHn) {
					const proseParts = extractHnTextParts(recoveredItemText, { skipBareUrls: true, minLength: 25 })
					story.paragraph = proseParts[0] || ''
					story.deck = ''
					story.bodyParagraphs = proseParts.slice(0, 3)
					delete story.leadParagraphs
					delete story.commentBy
					delete story.commentId
					story.image = false
					story.imageWidth = null
					story.imageHeight = null
				}
			}
		}

		updatedStories.push(story)
	}

	await resolveStoryImages(updatedStories, { refresh: opts.refresh })
	await fillMissingDigestsWithTopComments(updatedStories, { refresh: opts.refresh })

	return updatedStories
}

async function ensureCacheDirs() {
	await fs.ensureDir('cache/hn/item')
	await fs.ensureDir('cache/url')
	await fs.ensureDir('cache/img-meta')
}

// Adds article previews, images, and comment fallbacks to raw HN story items
async function prepareStories(items, opts) {
	const stories = []
	for (const story of items) {
		const external = parseExternalUrl(story.url)
		if (!external) { // Self post
			story.url = 'https://news.ycombinator.com/item?id='+story.id
			story.domain = 'news.ycombinator.com'
			const rawParts = extractHnTextParts(story.text, { skipBareUrls: true })
			story.paragraph = rawParts[0] || ''
			story.deck = ''
			story.bodyParagraphs = rawParts.slice(0, 3)
			story.image = false
			story.imageWidth = null
			story.imageHeight = null
		} else {
			story.url = external.url
			story.domain = psl.parse(external.parsed.hostname).domain || external.parsed.hostname.replace(/^www\./i, '')
			const info = await page_info(story.url).catch(error => {
				console.warn(`Could not load article preview for ${story.url}: ${error.message}`)
				return {}
			})
			story.paragraph = info.paragraph || ''
			story.deck = info.deck || ''
			story.bodyParagraphs = info.paragraphs || []
			if (!story.paragraph && !story.bodyParagraphs.length && story.text) {
				const proseParts = extractHnTextParts(story.text, { skipBareUrls: true, minLength: 25 })
				if (proseParts.length) {
					story.paragraph = proseParts[0]
					story.bodyParagraphs = proseParts.slice(0, 3)
				}
			}
			story.image = info.image || false
			story.imageWidth = info.imageWidth || null
			story.imageHeight = info.imageHeight || null
			if (Array.isArray(info.imageCandidates) && info.imageCandidates.length) {
				story._imageCandidates = info.imageCandidates
			}
		}
		stories.push(story)
	}

	await resolveStoryImages(stories, { refresh: opts.refresh })
	await fillMissingDigestsWithTopComments(stories, { refresh: opts.refresh })

	return stories
}

// Annual editions are meant to be reopened years later, so keep our own copy of each photo
// instead of linking to the source site as the dailies do. A story whose photo cannot be
// saved falls back to the linked original.
async function saveAnnualImages(outDir, year, stories) {
	const dir = path.join(outDir, 'images', year)
	await fs.ensureDir(dir)
	const kept = new Set()
	for (const story of stories) {
		delete story.savedImage
		if (!story.image) continue
		const name = `${story.id}.webp`
		const file = path.join(dir, name)
		try {
			const photo = await sharp(await fetchImage(story.image))
				.rotate()
				.resize({ width: 1200, height: 1200, fit: 'inside', withoutEnlargement: true })
				.webp({ quality: 80 })
				.toBuffer()
			await fs.writeFile(file, photo)
		} catch (error) {
			console.warn(`Could not save image for story ${story.id}: ${error.message}`)
			if (!await fs.exists(file)) continue // An earlier run may already have a copy
		}
		story.savedImage = `images/${year}/${name}`
		kept.add(name)
	}
	for (const name of await fs.readdir(dir)) {
		if (!kept.has(name)) await fs.remove(path.join(dir, name))
	}
}

async function writeAnnualEdition(outDir, year, stories) {
	const editions = await collectEditions(outDir)
	const annuals = [...new Set([...await collectAnnuals(outDir), year])].sort()
	const html = pug.renderFile('index.pug', {
		stories: formatStoriesForRender(stories).map(story => (
			story.image && story.savedImage ? { ...story, image: `../${story.savedImage}` } : story
		)),
		jobs: [],
		annual: year,
		annuals,
		editions,
		basePath: '..',
		isRoot: false,
	})
	await fs.outputFile(path.join(outDir, 'editions', `${year}.html`), html)
	await writeManifest(outDir, editions, annuals)
	await copyStaticAssets(outDir)
}

async function generateAnnualEdition(opts) {
	const hnOpts = { refresh: opts.refresh }
	// Ask for spares: some hits are deleted, dead, or a second submission of the same link
	const ids = await topStoryIdsForYear(Number(opts.annual), STORIES_PER_EDITION + 15)
	const candidates = []
	for (const id of ids) {
		const item = await getitem(id, hnOpts)
		if (isPublishableStory(item)) candidates.push(item)
	}
	candidates.sort((a, b) => b.score - a.score)
	const seenUrls = new Set()
	const top = candidates.filter((item) => {
		if (!item.url) return true
		if (seenUrls.has(item.url)) return false
		seenUrls.add(item.url)
		return true
	}).slice(0, STORIES_PER_EDITION)
	if (top.length < STORIES_PER_EDITION) {
		throw new Error(`Only found ${top.length} stories for ${opts.annual}; not publishing an incomplete annual edition.`)
	}

	const stories = await prepareStories(top, opts)
	await saveAnnualImages(opts.outDir, opts.annual, stories)
	await fs.outputJson(path.join(opts.outDir, 'data', `${opts.annual}.json`), buildEditionSnapshot(opts.annual, stories, []))
	await writeAnnualEdition(opts.outDir, opts.annual, stories)
	console.log(`Generated annual edition ${opts.annual} (${stories.length} stories) in ${path.resolve(opts.outDir)}`)
}

async function rebuildAnnualEdition(opts) {
	const snapshotPath = path.join(opts.outDir, 'data', `${opts.annual}.json`)
	if (!await fs.exists(snapshotPath)) {
		throw new Error(`No saved annual edition at ${snapshotPath}. Run with --annual ${opts.annual} first.`)
	}
	let { stories } = await fs.readJson(snapshotPath)
	if (opts.reextract) {
		stories = await reextractSnapshotStories(stories, opts)
		await saveAnnualImages(opts.outDir, opts.annual, stories)
		await fs.writeJson(snapshotPath, buildEditionSnapshot(opts.annual, stories, []))
	}
	await writeAnnualEdition(opts.outDir, opts.annual, stories)
	console.log(`Rebuilt annual edition ${opts.annual}${opts.reextract ? ' (re-extracted)' : ''} in ${path.resolve(opts.outDir)}`)
}

async function rebuildFromSnapshots(opts) {
	const dataDir = path.join(opts.outDir, 'data')
	const editionsDir = path.join(opts.outDir, 'editions')
	const rootIndexPath = path.join(opts.outDir, 'index.html')

	const availableSet = new Set()
	if (await fs.exists(dataDir)) {
		for (const file of await fs.readdir(dataDir)) {
			const match = file.match(/^(\d{4}-\d{2}-\d{2})\.json$/)
			if (match) availableSet.add(match[1])
		}
	}
	if (await fs.exists(editionsDir)) {
		for (const file of await fs.readdir(editionsDir)) {
			const match = file.match(/^(\d{4}-\d{2}-\d{2})\.html$/)
			if (match) availableSet.add(match[1])
		}
	}

	if (!availableSet.size && await fs.exists(rootIndexPath)) {
		const rootHtml = await fs.readFile(rootIndexPath, 'utf8')
		const dt = cheerio.load(rootHtml)('header.masthead time').first().attr('datetime') || ''
		const match = dt.match(/^(\d{4}-\d{2}-\d{2})/)
		if (match) availableSet.add(match[1])
	}

	const availableEditions = [...availableSet].sort()
	const targetKeys = selectTargetEditions(availableEditions, opts)
	if (!targetKeys.length) {
		console.log(`No matching editions found in ${path.resolve(opts.outDir)}. Nothing to rebuild.`)
		return
	}

	await fs.ensureDir(editionsDir)
	await fs.ensureDir(dataDir)

	const editions = await collectEditions(opts.outDir, targetKeys)
	const annuals = await collectAnnuals(opts.outDir)
	const latestKey = editions[editions.length - 1]
	const compileTemplate = pug.compileFile('index.pug')

	let fromJsonCount = 0
	let fromHtmlCount = 0

	for (const editionKey of targetKeys) {
		const snapshotPath = path.join(dataDir, `${editionKey}.json`)
		let stories = []
		let jobs = []

		if (await fs.exists(snapshotPath)) {
			const snapshot = await fs.readJson(snapshotPath)
			stories = Array.isArray(snapshot.stories) ? snapshot.stories : []
			jobs = Array.isArray(snapshot.jobs) ? snapshot.jobs : []
			fromJsonCount++
		} else {
			const editionHtmlPath = path.join(editionsDir, `${editionKey}.html`)
			const fallbackPath = (await fs.exists(editionHtmlPath))
				? editionHtmlPath
				: (editionKey === latestKey && await fs.exists(rootIndexPath) ? rootIndexPath : null)
			if (!fallbackPath) continue
			const extracted = extractEditionFromHtml(await fs.readFile(fallbackPath, 'utf8'))
			stories = extracted.stories
			jobs = extracted.jobs
			if (!stories.length) {
				throw new Error(`Could not extract any stories from ${fallbackPath}`)
			}
			await fs.writeJson(snapshotPath, buildEditionSnapshot(editionKey, stories, jobs))
			fromHtmlCount++
		}

		if (opts.reextract) {
			stories = await reextractSnapshotStories(stories, opts)
			await fs.writeJson(snapshotPath, buildEditionSnapshot(editionKey, stories, jobs))
		}

		const editionDate = new Date(`${editionKey}T12:00:00Z`)
		const formattedStories = formatStoriesForRender(stories)
		const baseData = {
			stories: formattedStories,
			jobs,
			editionDate,
			editionKey,
			editions,
			annuals,
		}
		await fs.writeFile(
			path.join(editionsDir, `${editionKey}.html`),
			compileTemplate({ ...baseData, basePath: '..', isRoot: false }),
		)
		if (editionKey === latestKey || !(await fs.exists(rootIndexPath))) {
			await fs.writeFile(
				rootIndexPath,
				compileTemplate({ ...baseData, basePath: '.', isRoot: true }),
			)
		}
	}

	await writeManifest(opts.outDir, editions, annuals)
	await copyStaticAssets(opts.outDir)

	const sources = []
	if (fromJsonCount) sources.push(`${fromJsonCount} from JSON`)
	if (fromHtmlCount) sources.push(`${fromHtmlCount} from HTML fallback`)
	if (opts.reextract) sources.push('re-extracted')
	console.log(`Rebuilt ${targetKeys.length} edition(s) [${targetKeys.join(', ')}] (${sources.join(', ')}; latest: ${latestKey}) in ${path.resolve(opts.outDir)}`)
}

;(async () => {
	const opts = parseArgs(process.argv.slice(2))
	await ensureCacheDirs()
	if (opts.annual) {
		await (opts.rebuild ? rebuildAnnualEdition(opts) : generateAnnualEdition(opts))
		return
	}
	if (opts.rebuild) {
		await rebuildFromSnapshots(opts)
		return
	}

	const hnOpts = { refresh: opts.refresh }

	const items = []
	for (const storyid of await hnget(opts.feed, hnOpts)) {
		const story = await getitem(storyid, hnOpts)
		if (!isPublishableStory(story)) continue
		items.push(story)
		if (items.length === STORIES_PER_EDITION) break
	}
	const stories = await prepareStories(items, opts)

	const jobs = []
	for (const jobid of (await hnget('jobstories', hnOpts)).slice(0, 3)) {
		const job = await getitem(jobid, hnOpts)
		if (!job) continue
		job.url ||= 'https://news.ycombinator.com/item?id='+job.id
		job.domain = psl.parse(new URL(job.url).hostname).domain
		const split = job.title.split(' ')
		const splitix = (split.findIndex(w => w.toLowerCase() === 'hiring') || 3)+1
		job.title1 = split.slice(0, splitix).join(' ')
		job.title2 = split.slice(splitix).join(' ')
		jobs.push(job)
	}

	const maxStoryTime = stories.length ? new Date(1000 * Math.max(...stories.map(s => s.time))) : new Date()
	const editionKey = opts.date || formatDateKey(opts.refresh ? new Date() : maxStoryTime)
	const editionDate = new Date(`${editionKey}T12:00:00Z`)

	const editionsDir = path.join(opts.outDir, 'editions')
	const dataDir = path.join(opts.outDir, 'data')
	await fs.ensureDir(editionsDir)
	await fs.ensureDir(dataDir)

	await fs.writeJson(path.join(dataDir, `${editionKey}.json`), buildEditionSnapshot(editionKey, stories, jobs))

	const editions = await collectEditions(opts.outDir, [editionKey])
	const annuals = await collectAnnuals(opts.outDir)
	const formattedStories = formatStoriesForRender(stories)
	const renderEdition = (basePath, isRoot) => pug.renderFile('index.pug', {
		stories: formattedStories,
		jobs,
		editionDate,
		editionKey,
		editions,
		annuals,
		basePath,
		isRoot,
	})

	await fs.writeFile(path.join(editionsDir, `${editionKey}.html`), renderEdition('..', false))
	await writeManifest(opts.outDir, editions, annuals)

	const rootIndexPath = path.join(opts.outDir, 'index.html')
	if (editionKey === editions[editions.length - 1] || !(await fs.exists(rootIndexPath))) {
		await fs.writeFile(rootIndexPath, renderEdition('.', true))
	}
	await copyStaticAssets(opts.outDir)

	console.log(`Generated edition ${editionKey} (${stories.length} stories, ${editions.length} archived) in ${path.resolve(opts.outDir)}`)
})().then(null, err => {throw err})
