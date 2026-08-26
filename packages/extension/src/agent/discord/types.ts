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
		sendMessage(
			tabId: number,
			message:
				| { type: 'DISCORD_DOM_OBSERVE' }
				| { type: 'DISCORD_SESSIONS_SCAN_V1'; generation: number }
				| {
						type: 'DISCORD_CONVERSATION_READ_V1'
						targetRef: string
					generation: number
					limit: 20
					maxChars: 8000
					deadlineAt: number
				  }
				| {
						type: 'DISCORD_DIRECT_MESSAGE_PREPARE_V1'
						targetRef: string
						conversationNonce: string
					  }
				| {
						type: 'DISCORD_DIRECT_MESSAGE_SEND_V1'
						targetRef: string
						conversationNonce: string
						message: string
						authorizationToken: string
				  }
		): Promise<unknown>
	}
}

export interface DiscordRuntimeSender {
	tab?: { url?: string }
	url?: string
}

export interface DiscordSessionSnapshot {
	generation: number
	accountSummary: { username: string | null; displayName: string | null; avatarUrl: string | null }
	directMessages: DiscordDirectMessageSummary[]
	channels: DiscordChannelSummary[]
	observedAt: string
	adapterVersion: string
}

export interface DiscordDirectMessageSummary {
	targetRef: string
	displayName: string
	avatarUrl: string | null
	lastVisibleMessage: string | null
	visibleTime: string | null
	unread: boolean
}

export interface DiscordChannelSummary {
	guildName: string
	channelName: string
	type: 'text' | 'voice' | 'announcement' | 'unknown'
	unread: boolean
	observedAt: string
}

export interface DiscordTargetRegistry {
	generation: number
	resolve(targetRef: string): Element | null
	resolveFriend(targetRef: string): Element | null
	register(element: Element): string
	registerFriend(element: Element): string
	clear(nextGeneration: number): void
}

export interface DiscordConversationSnapshot {
	generation: number
	targetRef: string
	conversationNonce: string
	friend: { displayName: string; avatarUrl: string | null }
	messages: Array<{
		direction: 'incoming' | 'outgoing'
		senderDisplayName: string
		visibleTime: string | null
		text: string
	}>
	totalChars: number
	truncatedBy: 'none' | 'count' | 'chars'
	observedAt: string
}

export type DiscordSendResult =
	| { status: 'sent'; observedAt: string }
	| { status: 'failed'; errorCode: string }
	| { status: 'unknown'; errorCode: 'DISCORD_SEND_RESULT_UNKNOWN' }
