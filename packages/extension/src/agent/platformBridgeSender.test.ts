import { describe, expect, it } from 'vitest'

import { validatePlatformSender } from './platformBridgeSender'

function sender(overrides: Record<string, unknown> = {}): chrome.runtime.MessageSender {
	return {
		url: 'https://dev.indofun.ai/page-agent',
		frameId: 0,
		tab: { id: 42, url: 'https://dev.indofun.ai/page-agent' } as chrome.tabs.Tab,
		...overrides,
	} as chrome.runtime.MessageSender
}

describe('platform bridge external sender validation', () => {
	it('derives the trusted origin and tab only from Chrome sender metadata', () => {
		expect(validatePlatformSender(sender())).toEqual({
			ok: true,
			tabId: 42,
			origin: 'https://dev.indofun.ai',
		})
	})

	it.each([
		[sender({ url: 'not-a-url' }), 'invalid_url'],
		[sender({ url: 'https://api.indofun.ai/page-agent', tab: { id: 42, url: 'https://api.indofun.ai/page-agent' } }), 'untrusted_origin'],
		[sender({ tab: { url: 'https://dev.indofun.ai/page-agent' } }), 'missing_tab'],
		[sender({ tab: { id: -1, url: 'https://dev.indofun.ai/page-agent' } }), 'missing_tab'],
		[sender({ frameId: 2 }), 'non_top_frame'],
		[sender({ tab: { id: 42, url: 'https://beta.indofun.ai/page-agent' } }), 'tab_origin_mismatch'],
		[sender({ tab: { id: 42 } }), 'tab_origin_mismatch'],
	])('rejects unsafe sender metadata with %s', (input, reason) => {
		expect(validatePlatformSender(input as chrome.runtime.MessageSender)).toEqual({ ok: false, reason })
	})
})
