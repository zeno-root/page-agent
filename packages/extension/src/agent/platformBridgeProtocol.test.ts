import { describe, expect, it } from 'vitest'

import {
	PAGE_AGENT_PROTOCOL_VERSION,
	REQUIRED_CAPABILITIES,
	parsePlatformHello,
} from './platformBridgeProtocol'

describe('platform bridge v2 protocol', () => {
	it('exports the bridge version and required capability contract', () => {
		expect(PAGE_AGENT_PROTOCOL_VERSION).toBe(2)
		expect(REQUIRED_CAPABILITIES).toEqual(['execute', 'stop', 'taskStatus'])
	})

	it.each(['a', 'a'.repeat(64)])(
		'accepts a valid hello with a boundary client instance id',
		(clientInstanceId) => {
			expect(
				parsePlatformHello({
					type: 'PAGE_AGENT_PLATFORM_HELLO',
					protocolVersion: 2,
					clientInstanceId,
				})
			).toEqual({
				type: 'PAGE_AGENT_PLATFORM_HELLO',
				protocolVersion: 2,
				clientInstanceId,
			})
		}
	)

	it('accepts and preserves a one-character whitespace client instance id', () => {
		expect(
			parsePlatformHello({
				type: 'PAGE_AGENT_PLATFORM_HELLO',
				protocolVersion: 2,
				clientInstanceId: ' ',
			})
		).toEqual({
			type: 'PAGE_AGENT_PLATFORM_HELLO',
			protocolVersion: 2,
			clientInstanceId: ' ',
		})
	})

	it('projects only trusted hello fields and ignores self-reported authority', () => {
		expect(
			parsePlatformHello({
				type: 'PAGE_AGENT_PLATFORM_HELLO',
				protocolVersion: 2,
				clientInstanceId: 'client-1',
				origin: 'https://indofun.ai',
				tabId: 42,
				script: '/trusted-looking.js',
				code: 'self-reported-code',
			})
		).toEqual({
			type: 'PAGE_AGENT_PLATFORM_HELLO',
			protocolVersion: 2,
			clientInstanceId: 'client-1',
		})
	})

	it('accepts a 16384-byte serialized hello and rejects 16385 bytes or unserializable input', () => {
		const exactHello = (size: number) => {
			const base = {
				type: 'PAGE_AGENT_PLATFORM_HELLO',
				protocolVersion: 2,
				clientInstanceId: 'client-1',
				padding: '',
			}
			const baseBytes = new TextEncoder().encode(JSON.stringify(base)).byteLength
			return { ...base, padding: 'x'.repeat(size - baseBytes) }
		}
		expect(parsePlatformHello(exactHello(16_384))).toMatchObject({ clientInstanceId: 'client-1' })
		expect(parsePlatformHello(exactHello(16_385))).toBeNull()

		const circular: Record<string, unknown> = {
			type: 'PAGE_AGENT_PLATFORM_HELLO',
			protocolVersion: 2,
			clientInstanceId: 'client-1',
		}
		circular.self = circular
		expect(parsePlatformHello(circular)).toBeNull()
	})

	it.each([
		null,
		[],
		new Date(),
		{},
		{
			type: 'PAGE_AGENT_PLATFORM_EXECUTE',
			protocolVersion: 2,
			clientInstanceId: 'client-1',
		},
		{
			type: 'PAGE_AGENT_PLATFORM_HELLO',
			protocolVersion: 1,
			clientInstanceId: 'client-1',
		},
		{
			type: 'PAGE_AGENT_PLATFORM_HELLO',
			protocolVersion: 3,
			clientInstanceId: 'client-1',
		},
		{
			type: 'PAGE_AGENT_PLATFORM_HELLO',
			protocolVersion: '2',
			clientInstanceId: 'client-1',
		},
		{
			type: 'PAGE_AGENT_PLATFORM_HELLO',
			protocolVersion: 2,
			clientInstanceId: '',
		},
		{
			type: 'PAGE_AGENT_PLATFORM_HELLO',
			protocolVersion: 2,
			clientInstanceId: 'a'.repeat(65),
		},
		{
			type: 'PAGE_AGENT_PLATFORM_HELLO',
			protocolVersion: 2,
			clientInstanceId: 42,
		},
	])('fails closed for an invalid or incompatible hello %#', (value) => {
		expect(parsePlatformHello(value)).toBeNull()
	})
})
