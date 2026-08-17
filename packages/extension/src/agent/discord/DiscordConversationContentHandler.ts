import { isTrustedDiscordLocation, observeDiscordDocument } from './DiscordDomAdapter'
import {
	isDiscordConversationReadMessage,
	readDiscordConversation,
} from './DiscordConversationReader'
import { sendDiscordDirectMessage } from './DiscordMessageSender'
import { isDiscordSessionsScanMessage, observeDiscordSessionIndex } from './DiscordSessionIndex'
import type { DiscordTargetRegistry } from './types'

type PrivateAccountFingerprint = readonly [
	username: string | null,
	displayName: string | null,
	avatarUrl: string | null,
]

export function createDiscordConversationContentHandler({
	document,
	location,
	registry,
}: {
	document: Document
	location: Location
	registry: DiscordTargetRegistry
}) {
	let indexedAccountFingerprint: PrivateAccountFingerprint | null = null
	let currentConversation: { targetRef: string; conversationNonce: string } | null = null
	return (message: unknown): unknown | undefined => {
		if (!isTrustedDiscordLocation(location)) return
		if (isDiscordSessionsScanMessage(message)) {
			indexedAccountFingerprint = null
			currentConversation = null
			const snapshot = observeDiscordSessionIndex(document, { generation: message.generation, registry })
			indexedAccountFingerprint = accountFingerprint(observeDiscordDocument(document, location))
			return snapshot
		}
		if (isDiscordConversationReadMessage(message)) {
			try {
				if (!sameDiscordAccount(indexedAccountFingerprint, observeDiscordDocument(document, location))) {
					return { errorCode: 'DISCORD_CONVERSATION_ACCOUNT_CHANGED' }
				}
				const snapshot = readDiscordConversation(document, { ...message, registry })
				currentConversation = {
					targetRef: snapshot.targetRef,
					conversationNonce: snapshot.conversationNonce,
				}
				return snapshot
			} catch (error) {
				const errorCode = typeof (error as { code?: unknown })?.code === 'string'
					? (error as { code: string }).code
					: 'DISCORD_CONVERSATION_UNSUPPORTED'
				return { errorCode: normalizeConversationError(errorCode) }
			}
		}
		if (!isDiscordDirectMessageSendMessage(message)) return
		if (!sameDiscordAccount(indexedAccountFingerprint, observeDiscordDocument(document, location))) {
			return { errorCode: 'DISCORD_SEND_ACCOUNT_CHANGED' }
		}
		if (!currentConversation || currentConversation.targetRef !== message.targetRef ||
			currentConversation.conversationNonce !== message.conversationNonce) {
			return { errorCode: 'DISCORD_SEND_CONVERSATION_STALE' }
		}
		currentConversation = null
		return sendDiscordDirectMessage({ ...message, document, registry })
	}
}

function isDiscordDirectMessageSendMessage(value: unknown): value is {
	type: 'DISCORD_DIRECT_MESSAGE_SEND_V1'
	targetRef: string
	conversationNonce: string
	message: string
	authorizationToken: string
} {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
	const request = value as Record<string, unknown>
	return (
		Object.keys(request).sort().join('\n') ===
			['authorizationToken', 'conversationNonce', 'message', 'targetRef', 'type'].join('\n') &&
		request.type === 'DISCORD_DIRECT_MESSAGE_SEND_V1' &&
		typeof request.targetRef === 'string' && /^dm_[A-Za-z0-9_-]{1,124}$/.test(request.targetRef) &&
		typeof request.conversationNonce === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(request.conversationNonce) &&
		typeof request.message === 'string' && request.message.length > 0 && request.message.length <= 2_000 &&
		!/[\u0000-\u001f\u007f-\u009f]/.test(request.message) &&
		typeof request.authorizationToken === 'string' && request.authorizationToken.length > 0 &&
		request.authorizationToken.length <= 256 && !/\s|[\u0000-\u001f\u007f-\u009f]/.test(request.authorizationToken)
	)
}

function sameDiscordAccount(
	indexedAccountFingerprint: PrivateAccountFingerprint | null,
	observation: ReturnType<typeof observeDiscordDocument>
): boolean {
	return Boolean(
		indexedAccountFingerprint &&
		observation.pageType === 'dm' &&
		observation.loginState === 'logged-in' &&
		indexedAccountFingerprint[0] === observation.username &&
		indexedAccountFingerprint[1] === observation.displayName &&
		indexedAccountFingerprint[2] === observation.avatarUrl
	)
}

function accountFingerprint(
	observation: ReturnType<typeof observeDiscordDocument>
): PrivateAccountFingerprint {
	return [observation.username, observation.displayName, observation.avatarUrl]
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
