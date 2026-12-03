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

const mains = [
	'.post-content-main',
	'.article-body-content',
	'.article-content',
	'.post-body',
	'.article-body',
	'.article-text',
	'.entry-content',
	'.post-content',
	'article',
	'main',
	'[role=main]',
	'.content',
	'.page-content',
	'.main-content',
	'.container',
	'.main',
	'section',
].flatMap(sel => {
	if (!sel.startsWith('.')) return sel
	if (!sel.includes('-')) return sel
	return [
		sel,
		sel.replace(/-/g, '_'),
		sel.replace(/-/g, '__'),
	]
}).flatMap(sel => {
	if (sel.startsWith('.')) {
		const cl = sel.replace(/^\./, '')
		return [
			`[id="${cl}" i]`,
			`[class~="${cl}" i]`,
		]
	} else {
		return sel
	}
})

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

function isBoilerplateText(text, url, pageTitle) {
	if (!text || text.length < 35) return true

	const patterns = [
		/^contribute to .+ development by creating an account on github\.?$/i,
		/^github is where people build software/i,
		/^(sign in|log in|create an account|subscribe|please enable (javascript|cookies))/i,
		/^(access denied|403 forbidden|404 not found|just a moment|checking your browser)/i,
		/^(we use cookies|this website uses cookies|by continuing to use)/i,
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
	$clean('header, .metadata, .byline, .author, .authors, .post-meta, .entry-meta, .article-meta, .caption, .share, .comments, .markdown-alert, [role="navigation"], [role="banner"], [role="contentinfo"], [aria-hidden="true"]').remove()

	const selectors = isHost('github.com', host)
		? ['#readme article.markdown-body > p', '#readme .markdown-body p', 'article.markdown-body p']
		: [...mains.map(m => `${m} p`), 'body p']

	let fallbackShort = null

	for (const sel of selectors) {
		const collected = []
		const seen = new Set()
		$clean(sel).each((_, el) => {
			if (collected.length >= maxCount) return
			const $el = $clean(el)
			if (isHost('github.com', host) && ($el.attr('align') === 'center' || $el.closest('[align="center"]').length)) {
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
			if (text.length >= 85 && hasSentenceEnd && !endsWithColon) {
				seen.add(norm)
				collected.push(text)
				return
			}
			if (!fallbackShort && text.length >= 55 && hasSentenceEnd && !endsWithColon) {
				fallbackShort = text
			}
		})
		if (collected.length) return collected
	}

	return fallbackShort ? [fallbackShort] : []
}

function getParagraphData($, html, url) {
	const pageTitle = cleanText($('meta[property="og:title"]').attr('content') || $('title').first().text())
	const metaDesc = extractMetaDescription($, url, pageTitle)
	const bodyParagraphs = extractBodyParagraphs(html, url, pageTitle, 3)
	const bodyPara = bodyParagraphs[0] || ''

	let chosen = metaDesc || bodyPara || ''
	// If meta description is quite short (< 70 chars) and we found a richer body paragraph, prefer the body paragraph
	if (metaDesc && metaDesc.length < 70 && bodyPara && bodyPara.length >= 100) {
		chosen = bodyPara
	}

	const normDeck = metaDesc ? normalizeForCompare(metaDesc) : ''
	const distinctBody = bodyParagraphs.filter(p => {
		const norm = normalizeForCompare(p)
		return norm && norm !== normDeck
	})

	const clip = (s) => (s.length > 850 ? s.slice(0, 800) + '…' : s)

	return {
		paragraph: chosen ? clip(chosen) : '',
		deck: metaDesc ? clip(metaDesc) : '',
		paragraphs: distinctBody.map(clip),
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

export async function page_info(url) {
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
