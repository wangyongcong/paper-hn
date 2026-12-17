import crypto from 'crypto'
import http from 'http'
import https from 'https'
import zlib from 'zlib'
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

function hashKey(key) {
	return crypto.createHash('sha256').update(key, 'binary')
		.digest('base64')
		.replace(/\+/g, '-')
		.replace(/\//g, '_')
		.replace(/=/g, '')
}

function fetchHtmlInsecure(url, redirectCount = 0) {
	return new Promise((resolve, reject) => {
		const parsed = new URL(url)
		const client = parsed.protocol === 'https:' ? https : http
		const req = client.get(url, {
			insecureHTTPParser: true,
			timeout: 10000,
			headers: {
				...FETCH_HEADERS,
				'Accept-Encoding': 'gzip, deflate, br',
			},
		}, (res) => {
			const status = res.statusCode || 0
			if ([301, 302, 303, 307, 308].includes(status) && res.headers.location && redirectCount < 5) {
				res.resume()
				const nextUrl = URLToolkit.buildAbsoluteURL(url, res.headers.location)
				fetchHtmlInsecure(nextUrl, redirectCount + 1).then(resolve, reject)
				return
			}
			if (status < 200 || status >= 300) {
				res.resume()
				reject(new Error(`HTTP error: ${status} for ${url}`))
				return
			}
			const ct = res.headers['content-type'] || ''
			if (!ct.startsWith('text/html')) {
				res.resume()
				resolve('')
				return
			}
			let stream = res
			const enc = (res.headers['content-encoding'] || '').toLowerCase()
			if (enc === 'gzip') stream = res.pipe(zlib.createGunzip())
			else if (enc === 'deflate') stream = res.pipe(zlib.createInflate())
			else if (enc === 'br') stream = res.pipe(zlib.createBrotliDecompress())
			const chunks = []
			stream.on('data', chunk => chunks.push(chunk))
			stream.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
			stream.on('error', reject)
		})
		req.on('timeout', () => req.destroy(new Error(`Timeout fetching ${url}`)))
		req.on('error', reject)
	})
}

async function gethtml(url) {
	const cache = `cache/url/${hashKey(url)}`
	if (await fs.exists(cache)) {
		return fs.readFile(cache, 'utf8')
	}
	let ret
	try {
		const res = await fetch(url, { timeout: 10000, headers: FETCH_HEADERS })
		if (!res.ok) {
			throw new Error(`HTTP error: ${res.status} for ${url}`)
		}
		if (res.headers.get('Content-Type')?.startsWith('text/html')) {
			ret = await res.text()
		} else {
			ret = ''
		}
	} catch (error) {
		if (/Parse Error|HPE_/i.test(error?.message || '')) {
			ret = await fetchHtmlInsecure(url)
		} else {
			throw error
		}
	}
	await fs.ensureDir('cache/url')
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
	if (text.length < 220 && /\b(?:enable|turn on|requires?|needs?|without)\s+javascript\b|\bjavascript\s+(?:is\s+)?(?:disabled|required)\b/i.test(text)) {
		return true
	}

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

const STRICT_GREETING_WORDS = String.raw`(?:hey+a?|hi+(?:ya)?|hello+|howdy|greetings|yo+|sup|dear)`
const GREETING_WORDS = String.raw`(?:${STRICT_GREETING_WORDS}|good\s+(?:morning|afternoon|evening|day)|morning|afternoon|evening|happy\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|weekend|holidays?|new\s+year))`
const GREETING_AUDIENCE = String.raw`(?:there|all|everyone|everybody|folks|friends|guys|gang|team|community|people|world|y'?all|hn|hacker\s+news|readers|devs|developers|builders|internet|strangers|op|author)`
const PURE_GREETING_RE = new RegExp(
	`^${GREETING_WORDS}(?:[\\s,]+${GREETING_AUDIENCE}){0,4}\\s*[,!:.\\-–—~]*$`,
	'i',
)
const STRICT_GREETING_LEAD_RE = new RegExp(`^${STRICT_GREETING_WORDS}\\b`, 'i')
const GREETING_LEAD_RE = new RegExp(`^${GREETING_WORDS}\\b`, 'i')
const LEADING_GREETING_PREFIX_RE = new RegExp(
	`^${GREETING_WORDS}(?:[\\s,]+${GREETING_AUDIENCE}){0,4}\\s*[,!:.\\-–—~]+\\s*`,
	'i',
)
const META_OPENER_RE = /^(?:(?:long[\s-]*time\s+(?:lurker|reader|fan|follower|subscriber)(?:\s+here)?(?:[,\s]+(?:first[\s-]*time\s+(?:poster|posting|commenter|submitter)(?:\s+here)?))?)|(?:first[\s-]*time\s+(?:poster|posting|commenter|submitter)(?:\s+here)?)|(?:(?:using\s+a\s+|posting\s+from\s+a\s+|this\s+is\s+a\s+)?throwaway(?:\s+account)?(?:\s+for\s+(?:obvious\s+)?reasons)?)|(?:(?:op|author|creator|founder|dev|developer|maintainer)\s+here)|(?:hope\s+(?:you(?:'re|\s+are)?(?:\s+all)?|everyone|everybody|all(?:\s+of\s+you)?|y'?all|this\s+finds\s+you)\s+(?:is\s+|are\s+)?(?:all\s+)?(?:doing\s+well|well|having\s+a\s+(?:good|great|nice|wonderful)\s+\w+))|(?:(?:sorry|apologies)\s+(?:for\s+the\s+(?:formatting|typo|typos|wall\s+of\s+text|rambling|mobile)|if\s+this\s+is\s+(?:off[\s-]*topic|the\s+wrong\s+place|not\s+allowed)[^.!?]*))|(?:thanks?\s+(?:in\s+advance|for\s+reading|for\s+listening|everyone|all|hn)))\s*[.!?]*$/i

export function isGreetingText(raw) {
	const text = typeof raw === 'string' ? raw.trim() : ''
	if (!text) return false
	if (PURE_GREETING_RE.test(text)) return true
	// Salutation line ending with a comma or colon (e.g. "Hey @alice,", "Dear Google team,", "Hi folks:")
	if (text.length <= 80 && /[,:]\s*$/.test(text) && GREETING_LEAD_RE.test(text)) return true
	// Short direct greeting to a named addressee (e.g. "Hey Bob!", "Hi Alice and Bob!")
	if (text.length <= 35 && STRICT_GREETING_LEAD_RE.test(text) && !/\?/.test(text) && text.split(/\s+/).length <= 4) {
		return true
	}
	return false
}

export function isPreambleText(raw) {
	const text = typeof raw === 'string' ? raw.trim() : ''
	if (!text) return false
	if (isGreetingText(text)) return true
	const withoutGreeting = text.replace(LEADING_GREETING_PREFIX_RE, '').trim()
	if (!withoutGreeting) return true
	return META_OPENER_RE.test(withoutGreeting)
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

function extractParagraphsFromHtml(html, url, pageTitle, maxCount = 3) {
	const host = new URL(url).hostname

	// Parse a fresh HTML5 DOM so stripping chrome never affects image extraction
	const $clean = cheerio.load(html)
	$clean('script, style, noscript, svg, template, nav, footer, aside, form, figure, figcaption, h1, h2, h3, h4, h5, h6').remove()
	$clean('header, .metadata, .byline, .author, .authors, .author-bio, .bio-block, .post-meta, .entry-meta, .article-meta, .caption, .share, .comments, .sidebar, .toc, #toc, .table-of-contents, .markdown-alert, blockquote.twitter-tweet, .twitter-tweet, [role="heading"], [role="navigation"], [role="banner"], [role="contentinfo"], [role="complementary"], [aria-hidden="true"]').remove()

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
			if (isPreambleText(text)) return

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

function extractBodyParagraphs(html, url, pageTitle, maxCount = 3) {
	const result = extractParagraphsFromHtml(html, url, pageTitle, maxCount)
	if (result.paragraphs.length || !/<noscript\b/i.test(html)) {
		return result
	}

	// Some SPAs ship a full static article fallback inside <noscript>
	const $raw = cheerio.load(html)
	const noscriptHtml = $raw('noscript').map((_, el) => $raw(el).html() || '').get().join('\n').trim()
	if (!noscriptHtml) return result
	return extractParagraphsFromHtml(`<body>${noscriptHtml}</body>`, url, pageTitle, maxCount)
}

function extractJsonLdArticleBody($, url, pageTitle, maxCount = 3) {
	const collected = []
	const seen = new Set()
	$('script[type="application/ld+json"]').each((_, el) => {
		if (collected.length >= maxCount) return
		try {
			const parsed = JSON.parse($(el).text())
			const nodes = Array.isArray(parsed) ? parsed : (parsed?.['@graph'] || [parsed])
			for (const node of nodes) {
				if (collected.length >= maxCount) break
				if (typeof node?.articleBody !== 'string') continue
				const parts = node.articleBody.split(/\r?\n\s*\r?\n+/)
				for (const part of parts) {
					if (collected.length >= maxCount) break
					const text = cleanText(part)
					if (text.length < 55) continue
					if (isBoilerplateText(text, url, pageTitle) || isBylineOrChrome(text)) continue
					const norm = normalizeForCompare(text)
					if (!norm || seen.has(norm)) continue
					seen.add(norm)
					collected.push(text)
				}
			}
		} catch {}
	})
	return collected
}

const STRUCTURAL_HEADING_RE = /^(?:introduction|overview|abstract|summary|background|motivation|preface|prologue|context|tl;?dr|table of contents|contents)$/i

function stripLeadingSectionHeading($, text) {
	if (!text) return text
	const headings = $('h1, h2, h3, h4')
		.map((_, el) => cleanText($(el).text()).replace(/[:.\s]+$/, '').trim())
		.get()
		.filter(h => h && h.length <= 40 && STRUCTURAL_HEADING_RE.test(h))
	for (const heading of headings) {
		const escaped = heading.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
		const match = text.match(new RegExp(`^${escaped}(?:\\s*[:\\-–—]|\\s+)\\s*(.+)$`, 'i'))
		if (match && match[1].length >= 40) {
			return match[1].trim()
		}
	}
	return text
}

function getParagraphData($, html, url) {
	const pageTitle = cleanText($('meta[property="og:title"]').attr('content') || $('title').first().text())
	const rawMetaDesc = extractMetaDescription($, url, pageTitle)
	let { paragraphs: bodyParagraphs } = extractBodyParagraphs(html, url, pageTitle)
	if (!bodyParagraphs.length) {
		bodyParagraphs = extractJsonLdArticleBody($, url, pageTitle)
	}
	const bodyPara = bodyParagraphs[0] || ''

	const normBody = bodyPara ? normalizeForCompare(bodyPara) : ''
	const normMeta = rawMetaDesc ? normalizeForCompare(rawMetaDesc) : ''
	const bodyStart = normBody.slice(0, Math.min(normBody.length, 50))
	const bodyPosInMeta = bodyStart.length >= 35 && normMeta ? normMeta.indexOf(bodyStart) : -1
	const metaPrefixedBody = bodyPosInMeta > 0 && bodyPosInMeta <= 100
	const metaMultiParaDump = bodyPosInMeta === 0 && Boolean(rawMetaDesc && rawMetaDesc.length > bodyPara.length + 40)
	const metaIsBodyDump = Boolean(bodyPara && (metaPrefixedBody || metaMultiParaDump))

	const metaDesc = metaIsBodyDump ? null : stripLeadingSectionHeading($, rawMetaDesc)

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

export function isBadImageUrl(imageUrl) {
	if (typeof imageUrl !== 'string') return true
	const trimmed = imageUrl.trim()
	if (!trimmed || !/^https?:\/\//i.test(trimmed)) return true
	if (trimmed === 'https://s4.reutersmedia.net/resources_v2/images/rcom-default.png') return true
	try {
		const parsed = new URL(trimmed)
		const host = parsed.hostname.toLowerCase()
		const pathname = parsed.pathname.toLowerCase()
		if (
			host === 'shields.io' || host.endsWith('.shields.io') ||
			host === 'badgen.net' || host.endsWith('.badgen.net') ||
			host === 'badge.fury.io' || host === 'codecov.io' || host === 'coveralls.io'
		) {
			return true
		}
		if (/\.ico$/i.test(pathname)) return true
		if (/(?:^|\/)(?:favicon|apple-touch-icon|mstile|android-chrome|safari-pinned-tab)(?:[-_.\d]|$)/i.test(pathname)) {
			return true
		}
		if (/\/actions\/workflows\/[^/]+\/badge\.svg$/i.test(pathname)) return true
		if (
			(host === 'youtube.com' || host.endsWith('.youtube.com')) &&
			/\/yt_1200\.png$/i.test(pathname)
		) {
			return true
		}
	} catch {
		return true
	}
	return false
}

export function getStoryImageRules(rankIndex = 0) {
	if (rankIndex === 0) {
		return { minWidth: 360, minHeight: 200, minRatio: 0.65, maxRatio: 3.0 }
	}
	if (rankIndex < 5) {
		return { minWidth: 280, minHeight: 150, minRatio: 0.45, maxRatio: 3.5 }
	}
	return { minWidth: 200, minHeight: 120, minRatio: 0.35, maxRatio: 4.0 }
}

export function isSuitableImageDims(width, height, rankIndex = 0) {
	if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
		return true
	}
	const { minWidth, minHeight, minRatio, maxRatio } = getStoryImageRules(rankIndex)
	if (width < minWidth || height < minHeight) return false
	const ratio = width / height
	return ratio >= minRatio && ratio <= maxRatio
}

export function isSuitableStoryImage(imageUrl, width, height, rankIndex = 0) {
	if (isBadImageUrl(imageUrl)) return false
	return isSuitableImageDims(width, height, rankIndex)
}

function parseHtmlPxDim(raw) {
	if (raw == null) return null
	const match = String(raw).trim().match(/^(\d+(?:\.\d+)?)(?:px)?$/i)
	if (!match) return null
	const n = Math.round(Number(match[1]))
	return Number.isFinite(n) && n >= 1 && n <= 20000 ? n : null
}

function isLikelyChromeImg($, el, absUrl, { allowLogoFilename = false } = {}) {
	const $el = $(el)
	if ($el.attr('aria-hidden') === 'true') return true
	if ($el.closest('header, nav, footer, aside, [role="banner"], [role="navigation"], [role="contentinfo"]').length) {
		return true
	}

	const attrW = parseHtmlPxDim($el.attr('width'))
	const attrH = parseHtmlPxDim($el.attr('height'))
	if ((attrW !== null && attrW < 200) || (attrH !== null && attrH < 120)) return true
	if (attrW !== null && attrH !== null) {
		const ratio = attrW / attrH
		if (ratio < 0.35 || ratio > 4.0) return true
	}

	const classAndId = `${$el.attr('class') || ''} ${$el.attr('id') || ''}`
	if (/\b(?:site-?logo|brand-?logo|navbar-?brand|avatar|gravatar|emoji|smiley|badge|icon|pixel|spacer)\b/i.test(classAndId)) {
		return true
	}

	if (!allowLogoFilename) {
		try {
			const pathname = new URL(absUrl).pathname.toLowerCase()
			const filename = pathname.split('/').pop() || ''
			if (/^(?:logo|site-?logo|brand-?logo|wordmark|brandmark|avatar|icon|badge|sprite|spacer|pixel)(?:[-_.\d]|$)/i.test(filename)) {
				return true
			}
		} catch {}
	}

	return false
}

function getImageCandidates(url, $, maxCandidates = 5) {
	const candidates = []
	const seen = new Set()
	const addCandidate = (rawSrc, dims = null) => {
		if (!rawSrc || candidates.length >= maxCandidates) return
		let absUrl
		try {
			absUrl = URLToolkit.buildAbsoluteURL(url, String(rawSrc).trim())
		} catch {
			return
		}
		if (isBadImageUrl(absUrl)) return
		if (dims && !isSuitableImageDims(dims.width, dims.height, 5)) return
		const key = absUrl.split('#')[0]
		if (seen.has(key)) return
		seen.add(key)
		candidates.push({
			url: absUrl,
			width: dims?.width || null,
			height: dims?.height || null,
		})
	}

	const hostname = new URL(url).hostname
	if (isHost('github.com', hostname)) {
		$('#readme img').each((_, el) => {
			if (candidates.length >= maxCandidates) return
			const rawSrc = $(el).attr('src')
			if (!rawSrc) return
			const lower = rawSrc.toLowerCase()
			if (lower.includes('badge') || lower.includes('shields.io')) return
			let absUrl
			try {
				absUrl = URLToolkit.buildAbsoluteURL(url, rawSrc.trim())
			} catch {
				return
			}
			if (isLikelyChromeImg($, el, absUrl, { allowLogoFilename: true })) return
			addCandidate(absUrl)
		})
	}

	const ogImageRaw = $('meta[property="og:image"]').attr('content') || $('meta[property="og:image:secure_url"]').attr('content')
	const ogW = parsePositiveInt($('meta[property="og:image:width"]').attr('content'))
	const ogH = parsePositiveInt($('meta[property="og:image:height"]').attr('content'))
	const ogDims = ogW && ogH ? { width: ogW, height: ogH } : null
	if (ogImageRaw) addCandidate(ogImageRaw, ogDims)
	addCandidate($('meta[property="twitter:image"]').attr('content'))
	addCandidate($('meta[name="twitter:image"]').attr('content'))

	const hasMain = mains.some(m => $(m).length > 0)
	const imgContainers = hasMain ? mains : ['body']
	for (const selector of imgContainers) {
		if (candidates.length >= maxCandidates) break
		$(`${selector} img`).each((_, el) => {
			if (candidates.length >= maxCandidates) return
			const rawSrc = $(el).attr('src')
			if (!rawSrc) return
			let absUrl
			try {
				absUrl = URLToolkit.buildAbsoluteURL(url, rawSrc.trim())
			} catch {
				return
			}
			if (isBadImageUrl(absUrl)) return
			if (isLikelyChromeImg($, el, absUrl)) return
			addCandidate(absUrl)
		})
	}

	return candidates
}

function redditParagraphs($, postId) {
	const post = `t3_${postId}`
	const body = $(`#${post}-post-rtjson-content, shreddit-post[id="${post}"] [slot="text-body"], .thing[data-fullname="${post}"] .usertext-body`).first()
	const raw = body.find('p').map((_, el) => cleanText($(el).text())).get()
		.filter(text => text && !/^\[(?:deleted|removed)\]$/i.test(text) && !isGreetingText(text))
	const substantive = raw.filter(text => text.length >= 35 && !/[,:]\s*$/.test(text) && !isPreambleText(text))
	const fallback = raw.filter(text => !/[,:]\s*$/.test(text) && !isPreambleText(text))
	const chosen = substantive.length ? substantive : (fallback.length ? fallback : raw)
	return chosen.slice(0, 3).map(clipText)
}

function redditPostImage($, baseUrl, postId) {
	const post = `t3_${postId}`
	const candidate =
		$('meta[property="og:image"]').attr('content') ||
		$(`shreddit-post[id="${post}"] img[src*="i.redd.it"], shreddit-post[id="${post}"] img[src*="preview.redd.it"]`).first().attr('src')
	if (!candidate) return null
	const absUrl = URLToolkit.buildAbsoluteURL(baseUrl, candidate)
	return isBadImageUrl(absUrl) ? null : absUrl
}

function parsePositiveInt(raw) {
	const n = Number.parseInt(String(raw ?? '').trim(), 10)
	return Number.isFinite(n) && n >= 16 && n <= 20000 ? n : null
}

function getImageMeta(url, $) {
	const candidates = getImageCandidates(url, $)
	const first = candidates[0] || null
	const fallbackDims = first && first.width && first.height ? { width: first.width, height: first.height } : null
	return { image: first?.url || null, fallbackDims, candidates }
}

export function parseImageDimensions(buf) {
	if (!Buffer.isBuffer(buf) || buf.length < 10) return null

	// PNG
	if (
		buf.length >= 24 &&
		buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
		buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
	) {
		const chunk = buf.toString('ascii', 12, 16)
		const offset = chunk === 'CgBI' ? 32 : 16
		if (buf.length >= offset + 8) {
			const width = buf.readUInt32BE(offset)
			const height = buf.readUInt32BE(offset + 4)
			if (width >= 16 && height >= 16 && width <= 20000 && height <= 20000) return { width, height }
		}
		return null
	}

	// GIF
	const sig6 = buf.toString('ascii', 0, 6)
	if (sig6 === 'GIF87a' || sig6 === 'GIF89a') {
		const width = buf.readUInt16LE(6)
		const height = buf.readUInt16LE(8)
		if (width >= 16 && height >= 16 && width <= 20000 && height <= 20000) return { width, height }
		return null
	}

	// WebP
	if (buf.length >= 30 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
		const fourcc = buf.toString('ascii', 12, 16)
		let width = 0
		let height = 0
		if (fourcc === 'VP8 ' && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
			width = buf.readUInt16LE(26) & 0x3fff
			height = buf.readUInt16LE(28) & 0x3fff
		} else if (fourcc === 'VP8L' && buf[20] === 0x2f) {
			const bits = buf.readUInt32LE(21)
			width = (bits & 0x3fff) + 1
			height = ((bits >> 14) & 0x3fff) + 1
		} else if (fourcc === 'VP8X') {
			width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16))
			height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16))
		}
		if (width >= 16 && height >= 16 && width <= 20000 && height <= 20000) return { width, height }
		return null
	}

	// JPEG
	if (buf[0] === 0xff && buf[1] === 0xd8) {
		let pos = 2
		while (pos + 1 < buf.length) {
			if (buf[pos] !== 0xff) {
				pos++
				continue
			}
			while (pos < buf.length && buf[pos] === 0xff) pos++
			if (pos >= buf.length) break
			const marker = buf[pos++]
			if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
				if (marker === 0xd9) break
				continue
			}
			if (pos + 2 > buf.length) break
			const len = buf.readUInt16BE(pos)
			if (len < 2) break
			const isSOF =
				(marker >= 0xc0 && marker <= 0xc3) ||
				(marker >= 0xc5 && marker <= 0xc7) ||
				(marker >= 0xc9 && marker <= 0xcb) ||
				(marker >= 0xcd && marker <= 0xcf)
			if (isSOF) {
				if (pos + 7 > buf.length) return null
				const height = buf.readUInt16BE(pos + 3)
				const width = buf.readUInt16BE(pos + 5)
				if (width >= 16 && height >= 16 && width <= 20000 && height <= 20000) return { width, height }
				return null
			}
			pos += len
		}
		return null
	}

	// BMP
	if (buf.length >= 26 && buf[0] === 0x42 && buf[1] === 0x4d) {
		const width = buf.readInt32LE(18)
		const height = Math.abs(buf.readInt32LE(22))
		if (width >= 16 && height >= 16 && width <= 20000 && height <= 20000) return { width, height }
		return null
	}

	// AVIF / HEIC (ISO BMFF ispe box)
	if (buf.length >= 28 && buf.toString('ascii', 4, 8) === 'ftyp') {
		const ispeIdx = buf.indexOf('ispe', 12, 'ascii')
		if (ispeIdx >= 4 && ispeIdx + 16 <= buf.length) {
			const width = buf.readUInt32BE(ispeIdx + 8)
			const height = buf.readUInt32BE(ispeIdx + 12)
			if (width >= 16 && height >= 16 && width <= 20000 && height <= 20000) return { width, height }
		}
		return null
	}

	// SVG
	const head = buf.slice(0, Math.min(buf.length, 4096)).toString('utf8').trimStart()
	if (head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'))) {
		const tag = head.match(/<svg\b[^>]*>/i)?.[0]
		if (tag) {
			const wMatch = tag.match(/\bwidth\s*=\s*["']\s*([0-9.]+)(?:px)?\s*["']/i)
			const hMatch = tag.match(/\bheight\s*=\s*["']\s*([0-9.]+)(?:px)?\s*["']/i)
			if (wMatch && hMatch) {
				const width = Math.round(Number(wMatch[1]))
				const height = Math.round(Number(hMatch[1]))
				if (width >= 16 && height >= 16 && width <= 20000 && height <= 20000) return { width, height }
			}
			const vbMatch = tag.match(/\bviewBox\s*=\s*["']\s*[-0-9.]+\s+[-0-9.]+\s+([0-9.]+)\s+([0-9.]+)\s*["']/i)
			if (vbMatch) {
				const width = Math.round(Number(vbMatch[1]))
				const height = Math.round(Number(vbMatch[2]))
				if (width >= 16 && height >= 16 && width <= 20000 && height <= 20000) return { width, height }
			}
		}
	}

	return null
}

const IMAGE_FETCH_HEADERS = {
	'User-Agent': FETCH_HEADERS['User-Agent'],
	'Accept': 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
}

export async function fetchImage(imageUrl) {
	const res = await fetch(imageUrl, { timeout: 15000, size: 25 * 1024 * 1024, headers: IMAGE_FETCH_HEADERS })
	if (!res.ok) throw new Error(`HTTP error: ${res.status} for ${imageUrl}`)
	return res.buffer()
}

async function fetchImageDims(imageUrl, useRange) {
	const headers = { ...IMAGE_FETCH_HEADERS }
	if (useRange) headers.Range = 'bytes=0-65535'

	const res = await fetch(imageUrl, { timeout: 5000, headers })
	if ((res.status === 416 || res.status === 405) && useRange) {
		res.body?.destroy()
		return fetchImageDims(imageUrl, false)
	}
	if (!res.ok) {
		res.body?.destroy()
		return null
	}

	const maxBytes = 262144
	const chunks = []
	let total = 0

	const dims = await new Promise((resolve) => {
		let settled = false
		const finish = (result) => {
			if (settled) return
			settled = true
			res.body?.destroy()
			resolve(result)
		}

		res.body.on('data', (chunk) => {
			chunks.push(chunk)
			total += chunk.length
			const parsed = parseImageDimensions(Buffer.concat(chunks, total))
			if (parsed) {
				finish(parsed)
			} else if (total >= maxBytes) {
				finish(null)
			}
		})
		res.body.on('end', () => {
			const parsed = total > 0 ? parseImageDimensions(Buffer.concat(chunks, total)) : null
			finish(parsed)
		})
		res.body.on('error', () => finish(null))
	})

	if (!dims && useRange && res.status === 206) {
		return fetchImageDims(imageUrl, false)
	}
	return dims
}

export async function probeImageDimensions(imageUrl, { refresh = false } = {}) {
	if (!imageUrl || !/^https?:\/\//i.test(imageUrl)) return null

	const urlhash = crypto.createHash('sha256').update(imageUrl, 'binary')
		.digest('base64')
		.replace(/\+/g, '-')
		.replace(/\//g, '_')
		.replace(/=/g, '')
	const cachePath = `cache/img-meta/${urlhash}.json`
	if (!refresh && await fs.exists(cachePath)) {
		try {
			const cached = await fs.readJson(cachePath)
			if (parsePositiveInt(cached?.width) && parsePositiveInt(cached?.height)) {
				return { width: cached.width, height: cached.height }
			}
		} catch {}
	}

	try {
		const dims = await fetchImageDims(imageUrl, true)
		if (dims) {
			await fs.ensureDir('cache/img-meta')
			await fs.writeJson(cachePath, dims)
		}
		return dims
	} catch {
		return null
	}
}

async function getRedditInfo(url, postId, postPath) {
	const $ = cheerio.load(await gethtml(url).catch(() => ''))
	$('script').remove()
	let { image, fallbackDims, candidates } = getImageMeta(url, $)
	let paragraphs = redditParagraphs($, postId)
	if (!paragraphs.length) {
		const embed = `https://embed.reddit.com${postPath}/?embed=true&ref_source=embed&ref=share`
		try {
			const $embed = cheerio.load(await gethtml(embed))
			paragraphs = redditParagraphs($embed, postId)
			if (!image) {
				image = redditPostImage($embed, embed, postId)
				fallbackDims = null
				if (image) candidates = [{ url: image, width: null, height: null }]
			}
		} catch (error) {
			console.warn(`Could not load Reddit preview for ${url}: ${error.message}`)
		}
	}
	return {
		paragraph: paragraphs[0] || '',
		deck: '',
		paragraphs,
		image,
		imageWidth: fallbackDims?.width || null,
		imageHeight: fallbackDims?.height || null,
		imageCandidates: candidates,
	}
}

function normalizeUrlKey(rawUrl) {
	try {
		const u = new URL(rawUrl)
		const host = u.hostname.replace(/^www\./i, '').toLowerCase()
		const pathname = u.pathname.replace(/\/+$/, '').toLowerCase()
		return { host, pathname, key: `${host}${pathname}` }
	} catch {
		return null
	}
}

async function fetchCachedText(cachePrefix, url, headers) {
	const cache = `cache/url/${hashKey(`${cachePrefix}:${url}`)}`
	if (await fs.exists(cache)) {
		return fs.readFile(cache, 'utf8')
	}
	const res = await fetch(url, { timeout: 8000, headers })
	if (!res.ok) return ''
	const text = await res.text()
	await fs.ensureDir('cache/url')
	await fs.writeFile(cache, text)
	return text
}

async function extractFeedInfo(url, html) {
	const parsed = new URL(url)
	const feedUrls = new Set()

	if (html) {
		const $ = cheerio.load(html)
		$('link[rel="alternate"][type*="rss"], link[rel="alternate"][type*="atom"]').each((_, el) => {
			const href = $(el).attr('href')
			if (!href) return
			try {
				feedUrls.add(new URL(href, url).toString())
			} catch {}
		})
	}
	if (isHost('substack.com', parsed.hostname) && parsed.pathname.startsWith('/p/')) {
		feedUrls.add(`${parsed.origin}/feed`)
	}
	if (!feedUrls.size) return null

	const want = normalizeUrlKey(url)
	if (!want) return null

	for (const feedUrl of [...feedUrls].slice(0, 2)) {
		let xml = ''
		try {
			xml = await fetchCachedText('feed', feedUrl, {
				...FETCH_HEADERS,
				'Accept': 'application/rss+xml,application/atom+xml,application/xml,text/xml;q=0.9,*/*;q=0.8',
			})
		} catch {
			continue
		}
		if (!xml) continue

		const $xml = cheerio.load(xml, { xmlMode: true })
		let matched = null
		$xml('item, entry').each((_, el) => {
			if (matched) return
			const $el = $xml(el)
			const linkHref = $el.find('link[rel="alternate"]').first().attr('href') || $el.find('link').first().attr('href') || $el.find('link').first().text().trim()
			const guid = $el.find('guid, id').first().text().trim()
			const candidates = [linkHref, guid].map(normalizeUrlKey).filter(Boolean)
			const exactMatch = candidates.some(c => c.key === want.key)
			const pathSegments = want.pathname.split('/').filter(Boolean)
			const slug = pathSegments[pathSegments.length - 1] || ''
			const pathMatch = !exactMatch && (pathSegments.length >= 2 || slug.length >= 12) &&
				candidates.some(c => c.pathname === want.pathname)
			if (!exactMatch && !pathMatch) return

			const title = cleanText($el.find('title').first().text())
			const rawDesc = $el.find('description, summary').first().text()
			const rawContent = $el.find('content\\:encoded, content').first().text()

			const descText = cleanText(cheerio.load(`<div>${rawDesc || ''}</div>`)('div').text())
			const validDeck = descText && !isBoilerplateText(descText, url, title) && !isBylineOrChrome(descText) ? descText : ''

			const bodyHtml = rawContent || rawDesc || ''
			const bodyParagraphs = bodyHtml
				? extractParagraphsFromHtml(`<body><article>${bodyHtml}</article></body>`, url, title).paragraphs
				: []

			let image = null
			const enclosure = $el.find('enclosure[type^="image/"]').first().attr('url')
			const mediaImg = $el.find('media\\:content[medium="image"], media\\:thumbnail').first().attr('url')
			const contentImg = bodyHtml ? cheerio.load(`<div>${bodyHtml}</div>`)('img').first().attr('src') : null
			const rawImg = enclosure || mediaImg || contentImg
			if (rawImg) {
				const absFeedImg = URLToolkit.buildAbsoluteURL(url, rawImg)
				if (!isBadImageUrl(absFeedImg)) image = absFeedImg
			}

			const bodyPara = bodyParagraphs[0] || ''
			const chosen = validDeck && !/\.\.\.$|…$/.test(validDeck) && (validDeck.length >= 70 || !bodyPara)
				? validDeck
				: (bodyPara || validDeck)
			if (!chosen && !bodyParagraphs.length) return

			const normDeck = validDeck ? normalizeForCompare(validDeck) : ''
			const distinctBody = bodyParagraphs.filter(p => {
				const norm = normalizeForCompare(p)
				return norm && !isNearDuplicate(norm, normDeck)
			})
			matched = {
				paragraph: chosen ? clipText(chosen) : '',
				deck: validDeck ? clipText(validDeck) : '',
				paragraphs: distinctBody.map(clipText),
				image,
			}
		})
		if (matched) return matched
	}

	return null
}

function cleanAcademicAbstract(raw) {
	if (!raw) return ''
	const stripped = String(raw).replace(/<[^>]+>/g, ' ')
	return cleanText(stripped)
		.replace(/^(?:abstract|summary)\s*[:.\-–—]?\s+/i, '')
		.trim()
}

function reconstructOpenAlexAbstract(invertedIndex) {
	if (!invertedIndex || typeof invertedIndex !== 'object') return ''
	const words = []
	for (const [word, positions] of Object.entries(invertedIndex)) {
		if (!Array.isArray(positions)) continue
		for (const pos of positions) {
			if (Number.isInteger(pos) && pos >= 0) words[pos] = word
		}
	}
	return cleanAcademicAbstract(words.filter(Boolean).join(' '))
}

function extractDoiFromUrl(url) {
	let decoded = url
	try {
		decoded = decodeURIComponent(url)
	} catch {}
	const match = decoded.match(/(?:^|[/?=&#])(10\.\d{4,9}\/[-._;()/:A-Za-z0-9]+)/)
	if (!match) return null
	return match[1]
		.replace(/\/(?:full|abstract|abs|pdf|html|epub)$/i, '')
		.replace(/[.,;]+$/, '')
}

function extractElsevierPiiFromUrl(url) {
	let decoded = url
	try {
		decoded = decodeURIComponent(url)
	} catch {}
	const match = decoded.match(/\/(S\d{4}-\d{3}[\dX]\(\d{2}\)\d{5}-[\dX])(?:[/?#]|$)/i)
	return match ? match[1].replace(/[^A-Za-z0-9]/g, '') : null
}

async function extractAcademicInfo(url) {
	let doi = extractDoiFromUrl(url)
	const pii = !doi ? extractElsevierPiiFromUrl(url) : null
	if (!doi && !pii) return null

	const cachePath = `cache/url/${hashKey(`academic:${url}`)}`
	if (await fs.exists(cachePath)) {
		try {
			const cached = await fs.readJson(cachePath)
			return cached?.paragraph ? cached : null
		} catch {}
	}

	const apiHeaders = {
		'User-Agent': 'PaperHN/1.0 (https://hn.ycwang.me)',
		'Accept': 'application/json',
	}
	let abstract = ''

	try {
		if (!doi && pii) {
			const res = await fetch(`https://api.crossref.org/works?filter=alternative-id:${encodeURIComponent(pii)}&rows=1`, {
				timeout: 8000,
				headers: apiHeaders,
			})
			if (res.ok) {
				const data = await res.json()
				const item = data?.message?.items?.[0]
				if (item?.DOI) doi = item.DOI
				if (item?.abstract) abstract = cleanAcademicAbstract(item.abstract)
			}
		} else if (doi) {
			const res = await fetch(`https://api.crossref.org/works/${encodeURIComponent(doi)}`, {
				timeout: 8000,
				headers: apiHeaders,
			})
			if (res.ok) {
				const data = await res.json()
				if (data?.message?.abstract) abstract = cleanAcademicAbstract(data.message.abstract)
			}
		}
	} catch {}

	if (!abstract && doi) {
		try {
			const res = await fetch(`https://api.openalex.org/works/https://doi.org/${encodeURIComponent(doi)}`, {
				timeout: 8000,
				headers: apiHeaders,
			})
			if (res.ok) {
				const data = await res.json()
				abstract = reconstructOpenAlexAbstract(data?.abstract_inverted_index)
			}
		} catch {}
	}

	const result = abstract.length >= 40
		? { paragraph: clipText(abstract), deck: '', paragraphs: [clipText(abstract)] }
		: null

	try {
		await fs.ensureDir('cache/url')
		await fs.writeJson(cachePath, result || { paragraph: '' })
	} catch {}

	return result
}

const YOUTUBE_VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/
const YOUTUBE_THUMBNAIL_VARIANTS = ['maxresdefault.jpg', 'sddefault.jpg', 'hqdefault.jpg', 'mqdefault.jpg']

export function extractYouTubeVideoId(rawUrl) {
	let parsed
	try {
		parsed = new URL(rawUrl)
	} catch {
		return null
	}
	const host = parsed.hostname.toLowerCase().replace(/^www\./, '')
	const segments = parsed.pathname.split('/').filter(Boolean)

	if (host === 'youtu.be') {
		const id = segments[0]
		if (id && YOUTUBE_VIDEO_ID_RE.test(id)) return id
		const v = parsed.searchParams.get('v')
		return v && YOUTUBE_VIDEO_ID_RE.test(v) ? v : null
	}

	if (isHost('youtube.com', host) || isHost('youtube-nocookie.com', host)) {
		if (segments[0] === 'watch') {
			const v = parsed.searchParams.get('v')
			return v && YOUTUBE_VIDEO_ID_RE.test(v) ? v : null
		}
		if (['embed', 'shorts', 'live', 'v', 'e'].includes(segments[0])) {
			const id = segments[1]
			return id && YOUTUBE_VIDEO_ID_RE.test(id) ? id : null
		}
		const v = parsed.searchParams.get('v')
		if (v && YOUTUBE_VIDEO_ID_RE.test(v)) return v
	}

	return null
}

async function resolveYouTubeThumbnail(videoId) {
	for (const variant of YOUTUBE_THUMBNAIL_VARIANTS) {
		const candidateUrl = `https://i.ytimg.com/vi/${videoId}/${variant}`
		const dims = await probeImageDimensions(candidateUrl)
		if (dims && isSuitableImageDims(dims.width, dims.height, 5)) {
			return { url: candidateUrl, width: dims.width, height: dims.height }
		}
	}
	return null
}

async function getYouTubeInfo(videoId) {
	const thumb = await resolveYouTubeThumbnail(videoId).catch(() => null)
	return {
		paragraph: '',
		deck: '',
		paragraphs: [],
		image: thumb?.url || null,
		imageWidth: thumb?.width || null,
		imageHeight: thumb?.height || null,
		imageCandidates: thumb ? [thumb] : [],
	}
}

export async function page_info(url) {
	const { hostname, pathname } = new URL(url)
	if (isHost('reddit.com', hostname)) {
		const post = pathname.match(/^(\/(?:r|u|user)\/[\w-]+\/comments\/([a-z0-9]+))(?:\/|$)/i)
		if (post) return getRedditInfo(url, post[2].toLowerCase(), post[1])
	}

	const youtubeVideoId = extractYouTubeVideoId(url)
	if (youtubeVideoId) {
		return getYouTubeInfo(youtubeVideoId)
	}

	let html = ''
	let fetchError = null
	try {
		html = await gethtml(url)
	} catch (error) {
		fetchError = error
	}

	let paragraph = ''
	let deck = ''
	let paragraphs = []
	let image = null
	let fallbackDims = null
	let imageCandidates = []

	if (html) {
		const $ = cheerio.load(html)
		;({ paragraph, deck, paragraphs } = getParagraphData($, html, url))
		$('script').remove()
		;({ image, fallbackDims, candidates: imageCandidates } = getImageMeta(url, $))
	}

	if (!paragraph && !paragraphs.length) {
		const feedInfo = await extractFeedInfo(url, html).catch(() => null)
		if (feedInfo) {
			paragraph = feedInfo.paragraph
			deck = feedInfo.deck
			paragraphs = feedInfo.paragraphs
			if (feedInfo.image && !isBadImageUrl(feedInfo.image)) {
				if (!imageCandidates.some(c => c.url === feedInfo.image)) {
					imageCandidates.push({ url: feedInfo.image, width: null, height: null })
				}
				if (!image) {
					image = feedInfo.image
					fallbackDims = null
				}
			}
		}
	}

	if (!paragraph && !paragraphs.length) {
		const academicInfo = await extractAcademicInfo(url).catch(() => null)
		if (academicInfo) {
			paragraph = academicInfo.paragraph
			deck = academicInfo.deck
			paragraphs = academicInfo.paragraphs
		}
	}

	if (!paragraph && !paragraphs.length && !image && fetchError) {
		throw fetchError
	}

	return {
		paragraph,
		deck,
		paragraphs,
		image,
		imageWidth: fallbackDims?.width || null,
		imageHeight: fallbackDims?.height || null,
		imageCandidates,
	}
}
