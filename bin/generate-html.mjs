import {hnget, getitem} from '../lib/hn.mjs'
import {page_info} from '../lib/page-extract.mjs'
import pug from 'pug'
import fs from 'fs-extra'
import path from 'path'
import psl from 'psl'
import html2text from 'html2plaintext'

function parseArgs(argv) {
	const opts = {
		outDir: '.',
		refresh: process.env.REFRESH === '1' || process.env.REFRESH === 'true',
		rebuild: false,
		date: null,
		feed: 'topstories',
	}
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i]
		if (arg === '--refresh') {
			opts.refresh = true
		} else if (arg === '--rebuild') {
			opts.rebuild = true
		} else if (arg === '--out' && argv[i + 1]) {
			opts.outDir = argv[++i]
		} else if (arg === '--date' && argv[i + 1]) {
			opts.date = argv[++i]
		} else if (arg === '--feed' && argv[i + 1]) {
			opts.feed = argv[++i]
		}
	}
	if (opts.date && !/^\d{4}-\d{2}-\d{2}$/.test(opts.date)) {
		throw new Error(`Invalid --date "${opts.date}". Expected YYYY-MM-DD.`)
	}
	return opts
}

function formatDateKey(date) {
	return date.toISOString().slice(0, 10)
}

function shortenExcerpt(paragraph, limit = 210) {
	if (paragraph.length <= limit) return paragraph

	const sentence = paragraph.match(new RegExp(`^.{55,${limit}}[.!?](?=\\s|$)`, 'su'))
	if (sentence) return sentence[0]

	return paragraph.slice(0, limit).replace(/\s+\S*$/u, '').trimEnd() + '…'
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

async function rebuildFromSnapshots(opts) {
	const dataDir = path.join(opts.outDir, 'data')
	if (!(await fs.exists(dataDir))) {
		console.log(`No saved snapshots found in ${path.resolve(dataDir)}. Nothing to rebuild.`)
		return
	}

	const snapshotFiles = (await fs.readdir(dataDir))
		.map(file => file.match(/^(\d{4}-\d{2}-\d{2})\.json$/)?.[1])
		.filter(Boolean)
		.filter(key => !opts.date || key === opts.date)
		.sort()

	if (!snapshotFiles.length) {
		console.log(`No matching snapshots found in ${path.resolve(dataDir)}. Nothing to rebuild.`)
		return
	}

	const editionsDir = path.join(opts.outDir, 'editions')
	await fs.ensureDir(editionsDir)

	const editions = await collectEditions(opts.outDir, snapshotFiles)
	const latestKey = editions[editions.length - 1]
	const compileTemplate = pug.compileFile('index.pug')

	for (const editionKey of snapshotFiles) {
		const snapshot = await fs.readJson(path.join(dataDir, `${editionKey}.json`))
		const editionDate = new Date(`${editionKey}T12:00:00Z`)
		const baseData = {
			stories: snapshot.stories || [],
			jobs: snapshot.jobs || [],
			editionDate,
			editionKey,
			editions,
		}
		await fs.writeFile(
			path.join(editionsDir, `${editionKey}.html`),
			compileTemplate({ ...baseData, basePath: '..', isRoot: false }),
		)
		if (editionKey === latestKey) {
			await fs.writeFile(
				path.join(opts.outDir, 'index.html'),
				compileTemplate({ ...baseData, basePath: '.', isRoot: true }),
			)
		}
	}

	await fs.writeJson(path.join(opts.outDir, 'editions.json'), {
		latest: latestKey,
		editions,
	}, { spaces: 2 })

	console.log(`Rebuilt ${snapshotFiles.length} edition(s) from snapshots in ${path.resolve(opts.outDir)} (latest: ${latestKey})`)
}

;(async () => {
	const opts = parseArgs(process.argv.slice(2))
	if (opts.rebuild) {
		await rebuildFromSnapshots(opts)
		return
	}

	const hnOpts = { refresh: opts.refresh }

	await fs.ensureDir('cache/hn/item')
	await fs.ensureDir('cache/url')

	const stories = []
	for (const storyid of (await hnget(opts.feed, hnOpts)).slice(0, 30)) {
		const story = await getitem(storyid, hnOpts)
		if (!story || story.type !== 'story') continue // Filter out jobs/deleted
		if (story.text || !story.url) { // Self post
			story.url = 'https://news.ycombinator.com/item?id='+story.id
			story.domain = 'news.ycombinator.com'
			const rawParts = story.text ? story.text.split('<p>').map(p => html2text(p).trim()).filter(Boolean) : []
			story.paragraph = rawParts[0] || ''
			story.deck = ''
			story.bodyParagraphs = rawParts.slice(1)
			story.image = false
		} else {
			story.domain = psl.parse(new URL(story.url).hostname).domain
			const info = await page_info(story.url).catch(error => {
				console.warn(`Could not load article preview for ${story.url}: ${error.message}`)
				return {}
			})
			story.paragraph = info.paragraph
			story.deck = info.deck || ''
			story.bodyParagraphs = info.paragraphs || []
			story.image = info.image
		}
		const paragraph = story.paragraph?.trim()
		if (stories.length === 0) {
			// Lead story (#1): build a newspaper standfirst + complete opening paragraph
			const leadParagraphs = []
			if (story.deck && story.bodyParagraphs.length) {
				story.deck = shortenExcerpt(story.deck, 180)
				leadParagraphs.push(shortenExcerpt(story.bodyParagraphs[0], 280))
				if (leadParagraphs[0].length < 130 && story.bodyParagraphs[1]) {
					leadParagraphs.push(shortenExcerpt(story.bodyParagraphs[1], 180))
				}
			} else if (paragraph) {
				story.deck = ''
				leadParagraphs.push(shortenExcerpt(paragraph, 360))
			}
			story.leadParagraphs = leadParagraphs
			story.paragraph = leadParagraphs[0] || paragraph || ''
		} else if (paragraph) {
			if (stories.length === 1) {
				story.paragraph = shortenExcerpt(paragraph, story.image ? 260 : 320)
			} else if (stories.length < 5) {
				story.paragraph = shortenExcerpt(paragraph, story.image ? 240 : 320)
			} else {
				story.paragraph = shortenExcerpt(paragraph, story.image ? 210 : 250)
			}
		} else {
			story.paragraph = ''
		}
		stories.push(story)
	}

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

	await fs.writeJson(path.join(dataDir, `${editionKey}.json`), {
		editionKey,
		generatedAt: new Date().toISOString(),
		stories,
		jobs,
	})

	const editions = await collectEditions(opts.outDir, [editionKey])
	const renderEdition = (basePath, isRoot) => pug.renderFile('index.pug', {
		stories,
		jobs,
		editionDate,
		editionKey,
		editions,
		basePath,
		isRoot,
	})

	await fs.writeFile(path.join(editionsDir, `${editionKey}.html`), renderEdition('..', false))
	await fs.writeJson(path.join(opts.outDir, 'editions.json'), {
		latest: editions[editions.length - 1],
		editions,
	}, { spaces: 2 })

	const rootIndexPath = path.join(opts.outDir, 'index.html')
	if (editionKey === editions[editions.length - 1] || !(await fs.exists(rootIndexPath))) {
		await fs.writeFile(rootIndexPath, renderEdition('.', true))
	}

	console.log(`Generated edition ${editionKey} (${stories.length} stories, ${editions.length} archived) in ${path.resolve(opts.outDir)}`)
})().then(null, err => {throw err})
