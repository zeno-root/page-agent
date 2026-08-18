import { describe, expect, it, vi } from 'vitest'

import { createPlatformBridgeBackground } from './platformBridge.background'

function sender(): chrome.runtime.MessageSender {
	return {
		url: 'https://dev.indofun.ai/page-agent',
		frameId: 0,
		tab: { id: 42, url: 'https://dev.indofun.ai/page-agent' } as chrome.tabs.Tab,
	}
}

const hello = {
	type: 'PAGE_AGENT_PLATFORM_HELLO',
	protocolVersion: 2,
	clientInstanceId: 'client-01',
}

describe('platform bridge background handshake', () => {
	it('injects fixed isolated/main scripts and returns a reusable v2 session', async () => {
		const executeScript = vi.fn(async () => [])
		const bridge = createPlatformBridgeBackground({
			runtimeVersion: '1.8.5',
			scripting: { executeScript } as Pick<typeof chrome.scripting, 'executeScript'>,
			randomUUID: () => 'session-01',
		})

		await expect(bridge.handleExternalMessage(hello, sender())).resolves.toEqual({
			ok: true,
			extensionVersion: '1.8.5',
			protocolVersion: 2,
			bridgeSessionId: 'session-01',
			capabilities: [
				'execute', 'stop', 'taskStatus', 'appearance',
				'discordSessionsV1', 'discordConversationV1', 'discordMessageSendV1', 'discordConfirmV1',
			],
		})
		expect(executeScript).toHaveBeenNthCalledWith(1, {
			target: { tabId: 42 },
			files: ['content-scripts/content.js'],
			world: 'ISOLATED',
		})
		expect(executeScript).toHaveBeenNthCalledWith(2, {
			target: { tabId: 42 },
			files: ['main-world.js'],
			world: 'MAIN',
		})

		await expect(bridge.handleExternalMessage(hello, sender())).resolves.toMatchObject({
			bridgeSessionId: 'session-01',
		})
		expect(executeScript).toHaveBeenCalledTimes(2)
	})

	it('ignores invalid senders before injection', async () => {
		const executeScript = vi.fn(async () => [])
		const bridge = createPlatformBridgeBackground({
			runtimeVersion: '1.8.5',
			scripting: { executeScript } as Pick<typeof chrome.scripting, 'executeScript'>,
			randomUUID: () => 'session-01',
		})
		await expect(bridge.handleExternalMessage(hello, {
			...sender(),
			url: 'https://attacker.example/',
			tab: { id: 42, url: 'https://attacker.example/' } as chrome.tabs.Tab,
		})).resolves.toBeUndefined()
		expect(executeScript).not.toHaveBeenCalled()
	})

	it('returns only the stable injection error when Chrome rejects a fixed script', async () => {
		const bridge = createPlatformBridgeBackground({
			runtimeVersion: '1.8.5',
			scripting: { executeScript: vi.fn(async () => { throw new Error('internal chrome detail') }) } as unknown as Pick<typeof chrome.scripting, 'executeScript'>,
			randomUUID: () => 'session-01',
		})
		await expect(bridge.handleExternalMessage(hello, sender())).resolves.toEqual({
			ok: false,
			errorCode: 'PAGE_AGENT_BRIDGE_INJECTION_BLOCKED',
		})
	})

	it('validates an internal content request against the session signed for the same tab and client', async () => {
		const bridge = createPlatformBridgeBackground({
			runtimeVersion: '1.8.5',
			scripting: { executeScript: vi.fn(async () => []) } as unknown as Pick<typeof chrome.scripting, 'executeScript'>,
			randomUUID: () => 'session-01',
		})
		await bridge.handleExternalMessage(hello, sender())
		const sendResponse = vi.fn()
		const internalSender = { ...sender(), id: 'extension-id' }
		expect(bridge.handleInternalMessage({
			type: 'PAGE_AGENT_BRIDGE_SESSION_VALIDATE_V2',
			bridgeSessionId: 'session-01', clientInstanceId: 'client-01',
		}, internalSender, sendResponse, 'extension-id')).toBe(true)
		await vi.waitFor(() => expect(sendResponse).toHaveBeenCalledWith({ ok: true }))

		const staleResponse = vi.fn()
		expect(bridge.handleInternalMessage({
			type: 'PAGE_AGENT_BRIDGE_SESSION_VALIDATE_V2',
			bridgeSessionId: 'forged', clientInstanceId: 'client-01',
		}, internalSender, staleResponse, 'extension-id')).toBe(true)
		await vi.waitFor(() => expect(staleResponse).toHaveBeenCalledWith({
			ok: false, errorCode: 'PAGE_AGENT_BRIDGE_SESSION_STALE',
		}))
	})
})
