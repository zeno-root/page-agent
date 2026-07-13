import { describe, expect, it } from 'vitest'

import { validatePlatformSender } from './platformBridgeSender'

function sender(
	overrides: Partial<chrome.runtime.MessageSender> = {}
): chrome.runtime.MessageSender {
	return {
		url: 'https://indofun.ai/studio',
		frameId: 0,
		tab: {
			id: 42,
			url: 'https://indofun.ai/studio?task=1',
		} as chrome.tabs.Tab,
		...overrides,
	}
}

describe('platform bridge Chrome sender validation', () => {
	it.each([undefined, 0])('accepts the equivalent top-frame id %s', (frameId) => {
		expect(validatePlatformSender(sender({ frameId }))).toEqual({
			ok: true,
			tabId: 42,
			origin: 'https://indofun.ai',
		})
	})

	it('accepts a trusted sender when tab and frame origins match', () => {
		expect(
			validatePlatformSender(
				sender({
					url: 'http://localhost:4800/studio',
					tab: {
						id: 7,
						url: 'http://localhost:4800/history',
					} as chrome.tabs.Tab,
				})
			)
		).toEqual({ ok: true, tabId: 7, origin: 'http://localhost:4800' })
	})

	it.each([undefined, '', 'not a url', 'file:///tmp/index.html', 'ftp://indofun.ai/'])(
		'rejects an invalid sender URL %s',
		(url) => {
			expect(validatePlatformSender(sender({ url }))).toEqual({
				ok: false,
				reason: 'invalid_url',
			})
		}
	)

	it('rejects an untrusted sender even when the message body claims an official origin', () => {
		const hostileMessage = {
			type: 'PAGE_AGENT_PLATFORM_HELLO',
			protocolVersion: 2,
			clientInstanceId: 'hostile-client',
			origin: 'https://indofun.ai',
			tabId: 42,
		}

		expect(hostileMessage.origin).toBe('https://indofun.ai')
		expect(
			validatePlatformSender(
				sender({
					url: 'https://attacker.example/iframe',
					tab: {
						id: hostileMessage.tabId,
						url: 'https://attacker.example/',
					} as chrome.tabs.Tab,
				})
			)
		).toEqual({ ok: false, reason: 'untrusted_origin' })
	})

	it.each([
		undefined,
		{} as chrome.tabs.Tab,
		{ id: Number.NaN, url: 'https://indofun.ai/' } as chrome.tabs.Tab,
		{ id: 1.5, url: 'https://indofun.ai/' } as chrome.tabs.Tab,
		{ id: -1, url: 'https://indofun.ai/' } as chrome.tabs.Tab,
	])('rejects a missing or invalid tab %#', (tab) => {
		expect(validatePlatformSender(sender({ tab }))).toEqual({
			ok: false,
			reason: 'missing_tab',
		})
	})

	it('rejects a non-top frame', () => {
		expect(validatePlatformSender(sender({ frameId: 1 }))).toEqual({
			ok: false,
			reason: 'non_top_frame',
		})
	})

	it.each([
		undefined,
		'not a url',
		'https://beta.indofun.ai/studio',
		'https://indofun.ai.evil.example/studio',
	])('rejects a tab URL whose origin does not match sender.url: %s', (url) => {
		expect(
			validatePlatformSender(
				sender({ tab: { id: 42, url } as chrome.tabs.Tab })
			)
		).toEqual({ ok: false, reason: 'tab_origin_mismatch' })
	})
})
