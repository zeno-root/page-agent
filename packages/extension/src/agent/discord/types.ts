export const DISCORD_ADAPTER_VERSION = 'discord-dom-v1' as const

export type DiscordPageType = 'channel' | 'dm' | 'settings' | 'login' | 'unknown'
export type DiscordSafePath =
	| '/app/channel'
	| '/app/direct-message'
	| '/app/settings'
	| '/login'
	| '/unknown'
export type DiscordLoginState = 'logged-in' | 'logged-out' | 'unknown'
export type DiscordScanStatus = 'ready' | 'unsupported' | 'inaccessible' | 'timeout'
export type DiscordTabScope = 'current-window' | 'all-windows'

export interface DiscordDomObservation {
	origin: string
	pageType: DiscordPageType
	safePath: DiscordSafePath
	username: string | null
	displayName: string | null
	avatarUrl: string | null
	guildName: string | null
	channelName: string | null
	loginState: DiscordLoginState
	observedAt: string
	adapterVersion: typeof DISCORD_ADAPTER_VERSION
	scanStatus: DiscordScanStatus
}

export interface DiscordObservedIdentity extends DiscordDomObservation {
	tabId: number
	windowId: number
}

export interface DiscordBrowserTab {
	id?: number
	windowId?: number
	active?: boolean
	url?: string
}

export interface DiscordBrowserApi {
	tabs: {
		query(queryInfo: Record<string, unknown>): Promise<DiscordBrowserTab[]>
		sendMessage(tabId: number, message: { type: 'DISCORD_DOM_OBSERVE' }): Promise<unknown>
	}
}

export interface DiscordRuntimeSender {
	tab?: { url?: string }
	url?: string
}
