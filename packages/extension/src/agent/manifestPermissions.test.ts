import { describe, expect, it } from 'vitest'

// @ts-expect-error The WXT runtime config is intentionally authored in JavaScript.
import wxtConfig from '../../wxt.config.js'

const manifest = wxtConfig.manifest

if (!manifest || typeof manifest === 'function') {
	throw new Error('Expected wxt.config.js to expose a static manifest')
}

describe('extension manifest permissions', () => {
	it('keeps the approved unrestricted permission set without unrelated sensitive permissions', () => {
		expect(manifest.host_permissions).toEqual(['<all_urls>'])
		expect(manifest.permissions).toEqual(['tabs', 'tabGroups', 'sidePanel', 'storage', 'scripting'])
		expect(manifest.permissions).not.toContain('cookies')
		expect(manifest.permissions).not.toContain('history')
		expect(manifest.permissions).not.toContain('downloads')
	})

	it('allows external connections only from exact AIGC platform origins', () => {
		const matches = manifest.externally_connectable?.matches

		expect(matches).toEqual([
			'http://localhost:4800/*',
			'http://127.0.0.1:4800/*',
			'https://dev.indofun.ai/*',
			'https://beta.indofun.ai/*',
			'https://indofun.ai/*',
			'https://www.indofun.ai/*',
		])
		expect(matches).not.toContain('*://*.indofun.ai/*')
		expect(matches).not.toContain('<all_urls>')
	})
})
