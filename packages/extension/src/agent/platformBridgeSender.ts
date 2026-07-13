import { isTrustedIndofunAigcOrigin } from './pageBridgeAuth'

export type PlatformSenderValidation =
	| { ok: true; tabId: number; origin: string }
	| {
			ok: false
			reason:
				| 'invalid_url'
				| 'untrusted_origin'
				| 'missing_tab'
				| 'non_top_frame'
				| 'tab_origin_mismatch'
	  }

function parseHttpUrl(value: string | undefined): URL | null {
	if (!value) return null
	try {
		const url = new URL(value)
		return url.protocol === 'http:' || url.protocol === 'https:' ? url : null
	} catch {
		return null
	}
}

export function validatePlatformSender(
	sender: chrome.runtime.MessageSender
): PlatformSenderValidation {
	const senderUrl = parseHttpUrl(sender.url)
	if (!senderUrl) return { ok: false, reason: 'invalid_url' }
	if (!isTrustedIndofunAigcOrigin(senderUrl.href)) {
		return { ok: false, reason: 'untrusted_origin' }
	}

	const tabId = sender.tab?.id
	if (typeof tabId !== 'number' || !Number.isInteger(tabId) || tabId < 0) {
		return { ok: false, reason: 'missing_tab' }
	}
	if (sender.frameId !== undefined && sender.frameId !== 0) {
		return { ok: false, reason: 'non_top_frame' }
	}

	const tabUrl = parseHttpUrl(sender.tab?.url)
	if (!tabUrl || tabUrl.origin !== senderUrl.origin) {
		return { ok: false, reason: 'tab_origin_mismatch' }
	}

	return { ok: true, tabId, origin: senderUrl.origin }
}
