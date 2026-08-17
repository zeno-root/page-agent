import { describe, expect, it } from 'vitest'

import { containsUrlLikeText, redactUrlLikeText } from './DiscordUrlPolicy'

describe('Discord URL-like text policy', () => {
	it.each([
		'https://private.example/x',
		'ftp://private.example/archive',
		'custom:private-payload',
		'mailto:private@example.test',
		'//private.example/path',
		'www.private.example/path',
		'private.example/path',
		'192.0.2.42/path',
		'[label](https://private.example/x)',
	])('redacts and detects %s', (value) => {
		const redacted = redactUrlLikeText(value)
		expect(containsUrlLikeText(value)).toBe(true)
		expect(containsUrlLikeText(redacted)).toBe(false)
		expect(redacted).not.toContain('private.example')
	})

	it.each([
		'Note: keep this visible',
		'alpha: beta',
		'C: drive',
		'custom:payload',
		'ftp://private.example/archive',
		'mailto:private@example.test',
	])('only treats a scheme as URL-like when it has URL payload: %s', (value) => {
		const expected = ['custom:payload', 'ftp://private.example/archive', 'mailto:private@example.test'].includes(value)
		expect(containsUrlLikeText(value)).toBe(expected)
	})
})
