import { isTrustedIndofunAigcOrigin } from './pageBridgeAuth'

export type PlatformSenderValidation =
	| { ok: true; tabId: number; origin: string }
	| { ok: false; reason: 'invalid_url' | 'untrusted_origin' | 'missing_tab' | 'non_top_frame' | 'tab_origin_mismatch' }

export function validatePlatformSender(sender: chrome.runtime.MessageSender): PlatformSenderValidation {
	let pageUrl: URL
	try {
		pageUrl = new URL(sender.url ?? '')
	} catch {
		return { ok: false, reason: 'invalid_url' }
	}
	if (!isTrustedIndofunAigcOrigin(pageUrl.href)) {
		return { ok: false, reason: 'untrusted_origin' }
	}
	const tabId = sender.tab?.id
	if (!Number.isSafeInteger(tabId) || Number(tabId) <= 0) {
		return { ok: false, reason: 'missing_tab' }
	}
	if (sender.frameId !== 0) {
		return { ok: false, reason: 'non_top_frame' }
	}
	let tabUrl: URL
	try {
		tabUrl = new URL(sender.tab?.url ?? '')
	} catch {
		return { ok: false, reason: 'tab_origin_mismatch' }
	}
	if (tabUrl.origin !== pageUrl.origin) {
		return { ok: false, reason: 'tab_origin_mismatch' }
	}
	return { ok: true, tabId: Number(tabId), origin: pageUrl.origin }
}
