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
})
