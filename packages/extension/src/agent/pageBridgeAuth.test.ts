import { describe, expect, it } from 'vitest'

import {
	TRUSTED_AIGC_ORIGINS,
	isTrustedIndofunAigcOrigin,
	shouldExposePageBridge,
} from './pageBridgeAuth'

const EXPECTED_TRUSTED_AIGC_ORIGINS = [
	'http://localhost:4800',
	'http://127.0.0.1:4800',
	'https://dev.indofun.ai',
	'https://beta.indofun.ai',
	'https://indofun.ai',
	'https://www.indofun.ai',
] as const

describe('content script page bridge authorization', () => {
	it('exports the exact frozen trusted AIGC origin contract', () => {
		expect(TRUSTED_AIGC_ORIGINS).toEqual(EXPECTED_TRUSTED_AIGC_ORIGINS)
		expect(Object.isFrozen(TRUSTED_AIGC_ORIGINS)).toBe(true)
	})

	it.each(EXPECTED_TRUSTED_AIGC_ORIGINS)(
		'allows trusted AIGC origin %s without manual token pairing',
		(origin) => {
			expect(isTrustedIndofunAigcOrigin(`${origin}/studio?task=1#result`)).toBe(true)
			expect(
				shouldExposePageBridge({
					href: `${origin}/studio`,
					extensionToken: null,
					pageToken: null,
				})
			).toBe(true)
		}
	)

	it.each([
		'https://api.indofun.ai/',
		'https://creator.indofun.ai/',
		'https://staging.aigc.indofun.ai/',
		'https://indofun.ai:3333/',
		'https://www.indofun.ai:8443/',
		'http://indofun.ai/',
		'https://indofun.com/',
		'https://www.indofun.com/',
		'data:text/html,<h1>opaque</h1>',
		'about:blank',
		'file:///tmp/page.html',
		'ftp://indofun.ai/resource',
		'chrome-extension://extension-id/page.html',
	])('rejects non-trusted or opaque origin %s without token pairing', (href) => {
		expect(isTrustedIndofunAigcOrigin(href)).toBe(false)
		expect(
			shouldExposePageBridge({
				href,
				extensionToken: null,
				pageToken: null,
			})
		).toBe(false)
	})

	it('keeps token pairing for third-party pages', () => {
		expect(
			shouldExposePageBridge({
				href: 'https://example.com/',
				extensionToken: 'extension-token',
				pageToken: 'extension-token',
			})
		).toBe(true)
		expect(
			shouldExposePageBridge({
				href: 'https://example.com/',
				extensionToken: 'extension-token',
				pageToken: '',
			})
		).toBe(false)
	})
})
