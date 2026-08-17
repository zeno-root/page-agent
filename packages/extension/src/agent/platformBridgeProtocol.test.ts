import { describe, expect, it } from 'vitest'

import {
	PAGE_AGENT_PROTOCOL_VERSION,
	REQUIRED_CAPABILITIES,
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
})
