import { isTrustedDiscordLocation, observeDiscordDocument } from './DiscordDomAdapter'
import {
	isDiscordConversationReadMessage,
	readDiscordConversation,
} from './DiscordConversationReader'
import { isDiscordSessionsScanMessage, observeDiscordSessionIndex } from './DiscordSessionIndex'
import type { DiscordTargetRegistry } from './types'

type AccountSummary = { username: string | null; displayName: string | null; avatarUrl: string | null }

export function createDiscordConversationContentHandler({
	document,
	location,
	registry,
}: {
	document: Document
	location: Location
	registry: DiscordTargetRegistry
}) {
	let indexedAccount: AccountSummary | null = null
	return (message: unknown): unknown | undefined => {
		if (!isTrustedDiscordLocation(location)) return
		if (isDiscordSessionsScanMessage(message)) {
			const snapshot = observeDiscordSessionIndex(document, { generation: message.generation, registry })
			indexedAccount = snapshot.accountSummary
			return snapshot
		}
		if (!isDiscordConversationReadMessage(message)) return
		try {
			if (!sameDiscordAccount(indexedAccount, observeDiscordDocument(document, location))) {
				return { errorCode: 'DISCORD_CONVERSATION_ACCOUNT_CHANGED' }
			}
			return readDiscordConversation(document, { ...message, registry })
		} catch (error) {
			const errorCode = typeof (error as { code?: unknown })?.code === 'string'
				? (error as { code: string }).code
				: 'DISCORD_CONVERSATION_UNSUPPORTED'
			return { errorCode: normalizeConversationError(errorCode) }
		}
	}
}

function sameDiscordAccount(
	indexedAccount: AccountSummary | null,
	observation: ReturnType<typeof observeDiscordDocument>
): boolean {
	return Boolean(
		indexedAccount &&
		observation.pageType === 'dm' &&
		observation.loginState === 'logged-in' &&
		indexedAccount.username === observation.username &&
		indexedAccount.displayName === observation.displayName &&
		indexedAccount.avatarUrl === observation.avatarUrl
	)
}

function normalizeConversationError(errorCode: string):
	| 'DISCORD_CONVERSATION_TARGET_STALE'
	| 'DISCORD_CONVERSATION_ACCOUNT_CHANGED'
	| 'DISCORD_CONVERSATION_NOT_DM'
	| 'DISCORD_CONVERSATION_UNSUPPORTED'
	| 'DISCORD_CONVERSATION_TIMEOUT' {
	if (errorCode === 'DISCORD_CHANNEL_READ_FORBIDDEN') return 'DISCORD_CONVERSATION_NOT_DM'
	if (errorCode === 'DISCORD_CONVERSATION_TARGET_STALE') return errorCode
	if (errorCode === 'DISCORD_CONVERSATION_ACCOUNT_CHANGED') return errorCode
	if (errorCode === 'DISCORD_CONVERSATION_NOT_DM') return errorCode
	if (errorCode === 'DISCORD_CONVERSATION_TIMEOUT') return errorCode
	return 'DISCORD_CONVERSATION_UNSUPPORTED'
}
