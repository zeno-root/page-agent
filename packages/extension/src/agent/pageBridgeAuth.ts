export const TRUSTED_AIGC_ORIGINS = Object.freeze([
	'http://localhost:4800',
	'http://127.0.0.1:4800',
	'https://dev.indofun.ai',
	'https://beta.indofun.ai',
	'https://indofun.ai',
	'https://www.indofun.ai',
] as const)

const TRUSTED_AIGC_ORIGIN_SET = new Set<string>(TRUSTED_AIGC_ORIGINS)

export interface BridgeAuthorizationInput {
	href: string
	extensionToken: string | null | undefined
	pageToken: string | null | undefined
}

export function isTrustedIndofunAigcOrigin(href: string): boolean {
	try {
		const url = new URL(href)
		if (!['http:', 'https:'].includes(url.protocol)) return false
		return TRUSTED_AIGC_ORIGIN_SET.has(url.origin)
	} catch {
		return false
	}
}

export function shouldExposePageBridge({
	href,
	extensionToken,
	pageToken,
}: BridgeAuthorizationInput): boolean {
	if (isTrustedIndofunAigcOrigin(href)) return true
	if (!extensionToken || !pageToken) return false
	return pageToken === extensionToken
}
