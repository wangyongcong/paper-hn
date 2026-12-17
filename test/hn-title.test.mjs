import test from 'node:test'
import assert from 'node:assert/strict'
import { isPublishableStory, plainStoryTitle } from '../lib/hn.mjs'

test('HN 50938426 is eligible after the author corrects the headline', () => {
	const story = { id: 50938426, type: 'story', url: 'https://www.cloudflare.com/transparency/rss.xml' }
	story.title = '**INCORRECT** <s>Cloudflare warrant canary last updated 2024</s>'
	assert.equal(isPublishableStory(story), false)
	story.title = 'Cloudflare warrant canary **RSS FEED** last updated 2024'
	assert.equal(isPublishableStory(story), true)
	assert.equal(plainStoryTitle(story.title), 'Cloudflare warrant canary RSS FEED last updated 2024')
})

test('only explicit withdrawal markers disqualify an otherwise valid headline', () => {
	for (const title of ['[retracted] Original claim', '<del>Original claim</del>']) {
		assert.equal(isPublishableStory({ type: 'story', title }), false)
	}
	for (const title of ['Incorrect results in SQLite', 'How 404 error pages work', 'Python ** operator', 'Using <s> in HTML']) {
		assert.equal(isPublishableStory({ type: 'story', title }), true)
		assert.equal(plainStoryTitle(title), title)
	}
})
