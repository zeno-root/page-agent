import { describe, expect, it } from 'vitest'

import {
	PAGE_AGENT_PROTOCOL_VERSION,
	PLATFORM_CAPABILITIES,
	REQUIRED_CAPABILITIES,
	parseDiscordConversationRequest,
	parseDiscordSessionsRequest,
	parsePlatformHello,
} from './platformBridgeProtocol'

describe('platform bridge v2 protocol', () => {
	it('accepts only the exact hello schema for protocol v2', () => {
		expect(parsePlatformHello({
			type: 'PAGE_AGENT_PLATFORM_HELLO',
			protocolVersion: 2,
			clientInstanceId: 'client-01',
		})).toEqual({ protocolVersion: 2, clientInstanceId: 'client-01' })
		expect(PAGE_AGENT_PROTOCOL_VERSION).toBe(2)
		expect(REQUIRED_CAPABILITIES).toEqual(['execute', 'stop', 'taskStatus'])
	})

	it.each([
		null,
		{},
		{ type: 'PAGE_AGENT_PLATFORM_HELLO', protocolVersion: 1, clientInstanceId: 'c' },
		{ type: 'OTHER', protocolVersion: 2, clientInstanceId: 'c' },
		{ type: 'PAGE_AGENT_PLATFORM_HELLO', protocolVersion: 2, clientInstanceId: '' },
		{ type: 'PAGE_AGENT_PLATFORM_HELLO', protocolVersion: 2, clientInstanceId: 'x'.repeat(65) },
		{ type: 'PAGE_AGENT_PLATFORM_HELLO', protocolVersion: 2, clientInstanceId: 'c', origin: 'https://dev.indofun.ai' },
	])('rejects malformed or over-privileged hello input %#', (input) => {
		expect(parsePlatformHello(input)).toBeNull()
	})

	it('negotiates the Discord chat capabilities without weakening required task capabilities', () => {
		expect(REQUIRED_CAPABILITIES).toEqual(['execute', 'stop', 'taskStatus'])
		expect(PLATFORM_CAPABILITIES).toEqual(expect.arrayContaining([
			'execute',
			'stop',
			'taskStatus',
			'discordSessionsV1',
			'discordConversationV1',
			'discordMessageSendV1',
			'discordConfirmV1',
		]))
	})

	it('accepts only exact bounded Discord session and conversation requests', () => {
		expect(parseDiscordSessionsRequest({
			type: 'DISCORD_SESSIONS_SCAN_V1', tabId: 7, generation: 3,
		})).toEqual({ tabId: 7, generation: 3 })
		for (const invalid of [
			{ type: 'DISCORD_SESSIONS_SCAN_V1', tabId: 0, generation: 3 },
			{ type: 'DISCORD_SESSIONS_SCAN_V1', tabId: 7, generation: -1 },
			{ type: 'DISCORD_SESSIONS_SCAN_V1', tabId: 7, generation: 3, extra: 'forbidden' },
		]) expect(parseDiscordSessionsRequest(invalid)).toBeNull()

		const validConversation = {
			type: 'DISCORD_CONVERSATION_READ_V1',
			tabId: 7,
			targetRef: 'dm_A1',
			generation: 3,
			limit: 20,
			maxChars: 8000,
		}
		expect(parseDiscordConversationRequest(validConversation)).toEqual({
			tabId: 7, targetRef: 'dm_A1', generation: 3, limit: 20, maxChars: 8000,
		})
		for (const invalid of [
			{ ...validConversation, limit: 21 },
			{ ...validConversation, maxChars: 8001 },
			{ ...validConversation, targetRef: '' },
			{ ...validConversation, generation: -1 },
			{ ...validConversation, extra: 'forbidden' },
		]) expect(parseDiscordConversationRequest(invalid)).toBeNull()
	})
})
