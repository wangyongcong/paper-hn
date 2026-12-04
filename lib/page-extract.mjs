import crypto from 'crypto'
import fetch from 'node-fetch'
import fs from 'fs-extra'
import cheerio from 'cheerio'
import URLToolkit from 'url-toolkit'
import htmlEntities from 'html-entities'

const entities = new htmlEntities.AllHtmlEntities()

const FETCH_HEADERS = {
	'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
	'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
	'Accept-Language': 'en-US,en;q=0.9',
}

async function gethtml(url) {
	const urlhash = crypto.createHash('sha256').update(url, 'binary')
		.digest('base64')
		.replace(/\+/g, '-')
		.replace(/\//g, '_')
		.replace(/=/g, '')
	const cache = `cache/url/${urlhash}`
	if (await fs.exists(cache)) {
		return fs.readFile(cache, 'utf8')
	}
	const res = await fetch(url, { timeout: 10000, headers: FETCH_HEADERS })
	if (!res.ok) {
		throw new Error(`HTTP error: ${res.status} for ${url}`)
	}
	let ret
	if (res.headers.get('Content-Type')?.startsWith('text/html')) {
		ret = await res.text()
	} else {
		ret = ''
	}
	await fs.writeFile(cache, ret)
	return ret
}

function expandContentSelectors(selectors) {
	return selectors.flatMap(sel => {
		if (!sel.startsWith('.') || !sel.includes('-')) return sel
		return [sel, sel.replace(/-/g, '_'), sel.replace(/-/g, '__')]
	}).flatMap(sel => {
		if (!sel.startsWith('.')) return sel
		const name = sel.slice(1)
		return [`[id="${name}" i]`, `[class~="${name}" i]`]
	})
}

const articleContainers = expandContentSelectors([
	'.post-content-main',
	'.article-body-content',
	'.article-content',
	'.post-body',
	'.article-body',
	'.article-text',
	'.entry-content',
	'.post-content',
	'article',
])
const articleBodies = ['[itemprop~="articleBody"]', '.serendipity_entry_body', ...articleContainers]
const mainContainers = expandContentSelectors([
	'main',
	'[role=main]',
	'.content',
	'.page-content',
	'.main-content',
	'.container',
	'.main',
	'section',
])
const mains = [...articleContainers, ...mainContainers]

function isHost(host, match) {
	return host === match || match.endsWith('.' + host)
}

function cleanText(raw) {
	if (!raw) return ''
	return entities.decode(String(raw))
		.replace(/\s+/g, ' ')
		.replace(/([,;:])([A-Z][a-z]+)/g, '$1 $2')
		.trim()
}

function normalizeForCompare(str) {
	return str.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
}

function clipText(str) {
	return str.length > 850 ? str.slice(0, 800) + '…' : str
}

function isNearDuplicate(a, b) {
	if (!a || !b) return false
	if (a === b) return true
	const minLen = Math.min(a.length, b.length)
	if (minLen >= 50) {
		const prefix = Math.min(60, minLen)
		if (a.slice(0, prefix) === b.slice(0, prefix)) return true
		if (a.includes(b) || b.includes(a)) return true
	}
	return false
}

function isBoilerplateText(text, url, pageTitle) {
	if (!text || text.length < 35) return true

	const patterns = [
		/^contribute to .+ development by creating an account on github\.?$/i,
		/^github is where people build software/i,
		/^(sign in|log in|create an account|subscribe|please enable (javascript|cookies))/i,
		/^(access denied|403 forbidden|404 not found|just a moment|checking your browser)/i,
		/^(we use cookies|this website uses cookies|by continuing to use)/i,
		/^this (?:blog|site|website) is (?:written|maintained|licensed)\b/i,
		/^unless (?:otherwise noted|noted otherwise)\b.*\blicensed\b/i,
		/^(you signed in with another tab|reload to refresh your session)/i,
		/^enjoy the videos and music you love, upload original content/i,
	]
	if (patterns.some(rx => rx.test(text))) return true

	if (pageTitle) {
		const normText = normalizeForCompare(text)
		const normTitle = normalizeForCompare(pageTitle)
		if (normText && normTitle && normText === normTitle) {
			return true
		}
	}

	return false
}

function isBylineOrChrome(text) {
	// Date / author bylines (e.g. "Dec 3, 2026 by Sebastian Raschka", "By Jane Doe")
	if (text.length < 130) {
		if (/^(by\s+|written by|posted|published|updated|author[s]?:)/i.test(text)) return true
		if (/^(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+\d{1,2},?\s+\d{4}/i.test(text)) return true
		if (/^\d{4}-\d{2}-\d{2}\b/.test(text)) return true
		// Author list without sentence punctuation (e.g. "JP Aumasson, Mari Galicer, and John Graham-Cumming")
		if (!/[.!?]$/.test(text) && /,\s+.*\band\b/i.test(text) && text.split(/\s+/).length <= 16) return true
		// Short line with no sentence-ending punctuation and mostly capitalized words (names/titles)
		if (!/[.!?]/.test(text) && text.length < 95) {
			const words = text.split(/\s+/).filter(Boolean)
			const capWords = words.filter(w => /^[A-Z]/.test(w)).length
			if (words.length >= 3 && capWords / words.length >= 0.65) return true
		}
	}

	// Navigation / TOC bars separated by middots or pipes
	const sepCount = (text.match(/[·|•]/g) || []).length
	if (sepCount >= 3) return true

	// Image credits / photo captions
	if (/(©|photo credit|image credit|getty images|shutterstock)/i.test(text) && text.length < 220) return true

	// Contact/email or short placeholder notices
	if (/^(for .* inquiries|contact us|email\s)/i.test(text) && text.length < 100) return true

	return false
}

function extractMetaDescription($, url, pageTitle) {
	const host = new URL(url).hostname
	const rawCandidates = [
		$('meta[property="og:description"]').attr('content'),
		$('meta[name="description"]').attr('content'),
		$('meta[name="twitter:description"]').attr('content'),
		$('meta[property="twitter:description"]').attr('content'),
	]

	// Also check JSON-LD description if present
	$('script[type="application/ld+json"]').each((_, el) => {
		try {
			const parsed = JSON.parse($(el).text())
			const nodes = Array.isArray(parsed) ? parsed : (parsed?.['@graph'] || [parsed])
			for (const node of nodes) {
				if (typeof node?.description === 'string') {
					rawCandidates.push(node.description)
				}
			}
		} catch {}
	})

	const cleaned = []
	for (const raw of rawCandidates) {
		let text = cleanText(raw)
		if (!text) continue
		if (isHost('github.com', host)) {
			// Strip GitHub's trailing " - owner/repo" suffix
			text = text.replace(/\s+-\s+[\w.-]+\/[\w.-]+$/, '').trim()
		}
		if (isBoilerplateText(text, url, pageTitle)) continue
		if (isBylineOrChrome(text)) continue
		cleaned.push(text)
	}

	if (!cleaned.length) return null

	// Prefer a non-truncated description (no trailing "..."), and prefer fuller descriptions (>= 60 chars)
	cleaned.sort((a, b) => {
		const aTrunc = /\.\.\.$|…$/.test(a) ? 1 : 0
		const bTrunc = /\.\.\.$|…$/.test(b) ? 1 : 0
		if (aTrunc !== bTrunc) return aTrunc - bTrunc
		const aGood = a.length >= 60 ? 1 : 0
		const bGood = b.length >= 60 ? 1 : 0
		if (aGood !== bGood) return bGood - aGood
		return b.length - a.length
	})

	return cleaned[0]
}

function extractBodyParagraphs(html, url, pageTitle, maxCount = 3) {
	const host = new URL(url).hostname

	// Parse a fresh HTML5 DOM so stripping chrome never affects image extraction
	const $clean = cheerio.load(html)
	$clean('script, style, noscript, svg, template, nav, footer, aside, form, figure, figcaption').remove()
	$clean('header, .metadata, .byline, .author, .authors, .author-bio, .bio-block, .post-meta, .entry-meta, .article-meta, .caption, .share, .comments, .sidebar, .markdown-alert, blockquote.twitter-tweet, .twitter-tweet, [role="navigation"], [role="banner"], [role="contentinfo"], [role="complementary"], [aria-hidden="true"]').remove()

	// Some publishing systems separate prose with two line breaks instead of paragraphs.
	const articleBodySelector = articleBodies.join(', ')
	$clean(articleBodySelector).each((_, el) => {
		const body = $clean(el)
		if (body.find('p').length || body.find(articleBodySelector).length || body.children('br').length < 2) return
		const blocks = (body.html() || '').split(/(?:<br\b[^>]*>\s*){2,}/i)
		if (blocks.length < 2) return
		body.empty()
		for (const block of blocks) body.append($clean('<p>').html(block))
	})

	const github = isHost('github.com', host)
	const articleSelectors = articleBodies.map(sel => `${sel} p`)
	const selectors = github
		? ['#readme article.markdown-body > p', '#readme .markdown-body p', 'article.markdown-body p']
		: [...articleSelectors, ...mainContainers.map(sel => `${sel} p`), 'body p']

	let fallbackShort = null

	for (const sel of selectors) {
		const fromArticle = articleSelectors.includes(sel)
		const collected = []
		const seen = new Set()
		$clean(sel).each((_, el) => {
			if (collected.length >= maxCount) return
			const $el = $clean(el)
			if (github && ($el.attr('align') === 'center' || $el.closest('[align="center"]').length)) {
				return
			}
			const text = cleanText($el.text())
			if (text.length < 40) return

			const norm = normalizeForCompare(text)
			if (seen.has(norm)) return

			// Skip paragraphs that are mostly links (nav lists, badges, TOC)
			const linkTextLen = $el.find('a').toArray().reduce((sum, a) => sum + cleanText($clean(a).text()).length, 0)
			if (text.length > 0 && linkTextLen / text.length > 0.72) return

			if (isBoilerplateText(text, url, pageTitle)) return
			if (isBylineOrChrome(text)) return

			const endsWithColon = /:\s*$/.test(text)
			const hasSentenceEnd = /[.!?]["”’')\]]?(?:\s|$)/.test(text)
			if (text.length >= (fromArticle ? 55 : 85) && hasSentenceEnd && !endsWithColon) {
				seen.add(norm)
				collected.push(text)
				return
			}
			if (!fallbackShort && text.length >= 55 && hasSentenceEnd && !endsWithColon) {
				fallbackShort = text
			}
		})
		if (collected.length) return { paragraphs: collected, fromArticle }
	}

	return { paragraphs: fallbackShort ? [fallbackShort] : [], fromArticle: false }
}

function getParagraphData($, html, url) {
	const pageTitle = cleanText($('meta[property="og:title"]').attr('content') || $('title').first().text())
	const metaDesc = extractMetaDescription($, url, pageTitle)
	const { paragraphs: bodyParagraphs } = extractBodyParagraphs(html, url, pageTitle)
	const bodyPara = bodyParagraphs[0] || ''

	const metaTruncated = Boolean(metaDesc && /\.\.\.$|…$/.test(metaDesc))
	const metaHasUrls = Boolean(metaDesc && /https?:\/\//i.test(metaDesc))
	const metaTooShort = Boolean(metaDesc && metaDesc.length < 70 && bodyPara.length >= 100)

	let chosen = metaDesc || bodyPara
	if (bodyPara && (metaTruncated || metaHasUrls || metaTooShort)) {
		chosen = bodyPara
	}

	const normDeck = metaDesc ? normalizeForCompare(metaDesc) : ''
	const distinctBody = bodyParagraphs.filter(p => {
		const norm = normalizeForCompare(p)
		return norm && !isNearDuplicate(norm, normDeck)
	})

	return {
		paragraph: chosen ? clipText(chosen) : '',
		deck: metaDesc ? clipText(metaDesc) : '',
		paragraphs: distinctBody.map(clipText),
	}
}

function getImage(url, $) {
	if (isHost('github.com', new URL(url).hostname)) {
		const imgs = $('#readme img').filter((i, t) => {
			const src = ($(t).attr('src') || '').toLowerCase()
			if (!src || src.includes('badge') || src.includes('shields.io')) return false
			return true
		})
		if (imgs.length > 0) {
			return URLToolkit.buildAbsoluteURL(url, imgs.first().attr('src'))
		}
	}
	let tries = [
		$('meta[property="og:image"]').attr('content'),
		$('meta[property="twitter:image"]').attr('content'),
		$('meta[name="twitter:image"]').attr('content'),
		...mains.map(m => $(m + ' img').first().attr('src')),
		(mains.some(m => $(m).length > 0) ? false : $('body img').first().attr('src')),
	].filter(t => t)
		.filter(t => t !== 'https://s4.reutersmedia.net/resources_v2/images/rcom-default.png')
	if (tries.length > 0) {
		return URLToolkit.buildAbsoluteURL(url, tries[0])
	} else {
		return null
	}
}

function redditParagraphs($, postId) {
	const post = `t3_${postId}`
	const body = $(`#${post}-post-rtjson-content, shreddit-post[id="${post}"] [slot="text-body"], .thing[data-fullname="${post}"] .usertext-body`).first()
	const raw = body.find('p').map((_, el) => cleanText($(el).text())).get()
		.filter(text => text && !/^\[(?:deleted|removed)\]$/i.test(text))
	const substantive = raw.filter(text => text.length >= 35 && !/:\s*$/.test(text))
	return (substantive.length ? substantive : raw).slice(0, 3).map(clipText)
}

function redditPostImage($, baseUrl, postId) {
	const post = `t3_${postId}`
	const candidate =
		$('meta[property="og:image"]').attr('content') ||
		$(`shreddit-post[id="${post}"] img[src*="i.redd.it"], shreddit-post[id="${post}"] img[src*="preview.redd.it"]`).first().attr('src')
	return candidate ? URLToolkit.buildAbsoluteURL(baseUrl, candidate) : null
}

async function getRedditInfo(url, postId, postPath) {
	const $ = cheerio.load(await gethtml(url).catch(() => ''))
	$('script').remove()
	let image = getImage(url, $)
	let paragraphs = redditParagraphs($, postId)
	if (!paragraphs.length) {
		const embed = `https://embed.reddit.com${postPath}/?embed=true&ref_source=embed&ref=share`
		try {
			const $embed = cheerio.load(await gethtml(embed))
			paragraphs = redditParagraphs($embed, postId)
			if (!image) {
				image = redditPostImage($embed, embed, postId)
			}
		} catch (error) {
			console.warn(`Could not load Reddit preview for ${url}: ${error.message}`)
		}
	}
	return { paragraph: paragraphs[0] || '', deck: '', paragraphs, image }
}

export async function page_info(url) {
	const { hostname, pathname } = new URL(url)
	if (isHost('reddit.com', hostname)) {
		const post = pathname.match(/^(\/(?:r|u|user)\/[\w-]+\/comments\/([a-z0-9]+))(?:\/|$)/i)
		if (post) return getRedditInfo(url, post[2].toLowerCase(), post[1])
	}

	const html = await gethtml(url)
	const $ = cheerio.load(html)

	const { paragraph, deck, paragraphs } = getParagraphData($, html, url)
	$('script').remove()
	const image = getImage(url, $)

	return {
		paragraph,
		deck,
		paragraphs,
		image,
	}
}
