import { describe, expect, it, vi } from 'vitest'

import {
	createLegacyOpenHubExternalHandler,
	createPlatformBridgeBackground,
} from './platformBridge.background'

function hello(clientInstanceId = 'client-1') {
	return {
		type: 'PAGE_AGENT_PLATFORM_HELLO',
		protocolVersion: 2,
		clientInstanceId,
		tabId: 999,
		file: 'attacker.js',
		code: 'alert(document.cookie)',
	}
}

function sender(
	overrides: Partial<chrome.runtime.MessageSender> = {}
): chrome.runtime.MessageSender {
	return {
		url: 'https://indofun.ai/studio',
		frameId: 0,
		tab: {
			id: 42,
			url: 'https://indofun.ai/studio',
		} as chrome.tabs.Tab,
		...overrides,
	}
}

function createExecuteScriptMock() {
	return vi.fn(async (_injection: unknown) => [] as chrome.scripting.InjectionResult<unknown>[])
}

function createSendMessageMock() {
	return vi.fn(async (_tabId: number, _message: unknown) => undefined)
}

function deferred<T>() {
	let resolve!: (value: T) => void
	const promise = new Promise<T>((resolvePromise) => {
		resolve = resolvePromise
	})
	return { promise, resolve }
}

async function flushPromises() {
	await Promise.resolve()
	await Promise.resolve()
}

function createBackground(
	executeScript = createExecuteScriptMock(),
	sendMessage = createSendMessageMock()
) {
	let nextSessionId = 0
	return {
		background: createPlatformBridgeBackground({
			runtimeVersion: '1.8.1',
			scripting: {
				executeScript: executeScript as unknown as typeof chrome.scripting.executeScript,
			},
			tabs: {
				sendMessage: sendMessage as unknown as typeof chrome.tabs.sendMessage,
			},
			randomUUID: () => `bridge-session-${++nextSessionId}`,
		}),
		executeScript,
		sendMessage,
	}
}

describe('platform bridge background hello', () => {
	it('returns the extension and bridge capability contract after fixed script injection', async () => {
		const { background, executeScript, sendMessage } = createBackground()

		await expect(background.handleExternalMessage(hello(), sender())).resolves.toEqual({
			ok: true,
			extensionVersion: '1.8.1',
			protocolVersion: 2,
			bridgeSessionId: 'bridge-session-1',
			capabilities: ['execute', 'stop', 'taskStatus', 'appearance'],
		})
		expect(executeScript.mock.calls).toEqual([
			[
				{
					target: { tabId: 42 },
					files: ['content-scripts/content.js'],
					world: 'ISOLATED',
				},
			],
			[
				{
					target: { tabId: 42 },
					files: ['main-world.js'],
					world: 'MAIN',
				},
			],
		])
		expect(sendMessage).toHaveBeenCalledWith(42, {
			type: 'PAGE_AGENT_PLATFORM_SESSION_INIT',
			protocolVersion: 2,
			bridgeSessionId: 'bridge-session-1',
			clientInstanceId: 'client-1',
		})
		expect(executeScript.mock.invocationCallOrder[0]).toBeLessThan(
			sendMessage.mock.invocationCallOrder[0]
		)
		expect(sendMessage.mock.invocationCallOrder[0]).toBeLessThan(
			executeScript.mock.invocationCallOrder[1]
		)
	})

	it('returns a bounded injection failure when isolated session initialization fails', async () => {
		const executeScript = createExecuteScriptMock()
		const sendMessage = createSendMessageMock().mockRejectedValue(
			new Error('Receiving end does not exist after runtime reload')
		)
		const { background } = createBackground(executeScript, sendMessage)

		const response = await background.handleExternalMessage(hello(), sender())
		expect(response).toEqual({
			ok: false,
			errorCode: 'PAGE_AGENT_BRIDGE_INJECTION_BLOCKED',
		})
		expect(executeScript).toHaveBeenCalledTimes(1)
		expect(executeScript).toHaveBeenCalledWith({
			target: { tabId: 42 },
			files: ['content-scripts/content.js'],
			world: 'ISOLATED',
		})
		expect(JSON.stringify(response)).not.toContain('Receiving end')
	})

	it.each(['content injection', 'session init'] as const)(
		'retries the same client after a transient $s failure',
		async (failurePoint) => {
			const events: string[] = []
			let contentAttempts = 0
			let sessionInitAttempts = 0
			const executeScript = vi.fn(async (injection: unknown) => {
				const world = (injection as { world?: string }).world === 'ISOLATED' ? 'content' : 'main'
				events.push(world)
				if (
					world === 'content' &&
					++contentAttempts === 1 &&
					failurePoint === 'content injection'
				) {
					throw new Error('transient content injection failure')
				}
				return [] as chrome.scripting.InjectionResult<unknown>[]
			})
			const sendMessage = vi.fn(async (_tabId: number, message: unknown) => {
				const sessionInit = message as { bridgeSessionId: string }
				events.push(`init:${sessionInit.bridgeSessionId}`)
				if (++sessionInitAttempts === 1 && failurePoint === 'session init') {
					throw new Error('transient session init failure')
				}
				return undefined
			})
			const { background } = createBackground(executeScript, sendMessage)

			await expect(
				background.handleExternalMessage(hello('retry-client'), sender())
			).resolves.toEqual({
				ok: false,
				errorCode: 'PAGE_AGENT_BRIDGE_INJECTION_BLOCKED',
			})
			const retryStart = events.length
			await expect(
				background.handleExternalMessage(hello('retry-client'), sender())
			).resolves.toMatchObject({
				ok: true,
				bridgeSessionId: 'bridge-session-2',
			})

			expect(events.slice(retryStart)).toEqual(['content', 'init:bridge-session-2', 'main'])
		}
	)

	it('serializes different client initialization chains within one tab', async () => {
		const firstInit = deferred<undefined>()
		const events: string[] = []
		const executeScript = vi.fn(async (injection: unknown) => {
			events.push((injection as { world?: string }).world === 'ISOLATED' ? 'content' : 'main')
			return [] as chrome.scripting.InjectionResult<unknown>[]
		})
		let initCalls = 0
		const sendMessage = vi.fn(async (_tabId: number, message: unknown) => {
			const sessionInit = message as { clientInstanceId: string }
			events.push(`init:${sessionInit.clientInstanceId}:start`)
			if (++initCalls === 1) await firstInit.promise
			events.push(`init:${sessionInit.clientInstanceId}:end`)
			return undefined
		})
		const { background } = createBackground(executeScript, sendMessage)

		const first = background.handleExternalMessage(hello('client-a'), sender())
		await flushPromises()
		const second = background.handleExternalMessage(hello('client-b'), sender())
		await flushPromises()
		const executeCallsWhileFirstInitPending = executeScript.mock.calls.length
		firstInit.resolve(undefined)
		const [firstResponse, secondResponse] = await Promise.all([first, second])

		expect(executeCallsWhileFirstInitPending).toBe(1)
		expect(firstResponse).toMatchObject({ bridgeSessionId: 'bridge-session-1' })
		expect(secondResponse).toMatchObject({ bridgeSessionId: 'bridge-session-2' })
		expect(events).toEqual([
			'content',
			'init:client-a:start',
			'init:client-a:end',
			'main',
			'content',
			'init:client-b:start',
			'init:client-b:end',
			'main',
		])
	})

	it('returns no capability response and performs no injection for an invalid sender', async () => {
		const { background, executeScript } = createBackground()
		const hostileSender = sender({
			url: 'https://attacker.example/',
			tab: { id: 42, url: 'https://attacker.example/' } as chrome.tabs.Tab,
		})

		await expect(background.handleExternalMessage(hello(), hostileSender)).resolves.toBeUndefined()
		expect(executeScript).not.toHaveBeenCalled()
	})

	it.each([
		{ type: 'PAGE_AGENT_PLATFORM_HELLO', protocolVersion: 1, clientInstanceId: 'client-1' },
		{ type: 'PAGE_AGENT_PLATFORM_HELLO', protocolVersion: 2, clientInstanceId: '' },
	])('returns no response or injection for an invalid hello %#', async (invalidHello) => {
		const { background, executeScript } = createBackground()

		await expect(background.handleExternalMessage(invalidHello, sender())).resolves.toBeUndefined()
		expect(executeScript).not.toHaveBeenCalled()
	})

	it('reuses one session and does not reinject listeners for the same tab and client instance', async () => {
		const { background, executeScript } = createBackground()

		const first = await background.handleExternalMessage(hello('same-client'), sender())
		const duplicate = await background.handleExternalMessage(hello('same-client'), sender())

		expect(duplicate).toEqual(first)
		expect(executeScript).toHaveBeenCalledTimes(2)
	})

	it('shares one in-flight injection chain for concurrent hellos from the same page instance', async () => {
		let resolveFirstInjection:
			| ((result: chrome.scripting.InjectionResult<unknown>[]) => void)
			| null = null
		const executeScript = createExecuteScriptMock()
			.mockImplementationOnce(
				() =>
					new Promise((resolve) => {
						resolveFirstInjection = resolve
					})
			)
			.mockResolvedValue([])
		const { background } = createBackground(executeScript)

		const first = background.handleExternalMessage(hello('concurrent-client'), sender())
		const duplicate = background.handleExternalMessage(hello('concurrent-client'), sender())

		expect(executeScript).toHaveBeenCalledTimes(1)
		expect(resolveFirstInjection).not.toBeNull()
		resolveFirstInjection!([])
		const [firstResponse, duplicateResponse] = await Promise.all([first, duplicate])

		expect(firstResponse).toMatchObject({ bridgeSessionId: 'bridge-session-1' })
		expect(duplicateResponse).toEqual(firstResponse)
		expect(executeScript).toHaveBeenCalledTimes(2)
	})

	it('creates a new session for a new page instance in the same tab', async () => {
		const { background, executeScript } = createBackground()

		const first = await background.handleExternalMessage(hello('client-a'), sender())
		const next = await background.handleExternalMessage(hello('client-b'), sender())

		expect(first).toMatchObject({ bridgeSessionId: 'bridge-session-1' })
		expect(next).toMatchObject({ bridgeSessionId: 'bridge-session-2' })
		expect(executeScript).toHaveBeenCalledTimes(4)
	})

	it('returns a stable injection error without exposing Chrome internals', async () => {
		const executeScript = createExecuteScriptMock().mockRejectedValue(
			new Error('Cannot access contents of url chrome://settings')
		)
		const { background } = createBackground(executeScript)

		const response = await background.handleExternalMessage(hello(), sender())

		expect(response).toEqual({
			ok: false,
			errorCode: 'PAGE_AGENT_BRIDGE_INJECTION_BLOCKED',
		})
		expect(JSON.stringify(response)).not.toContain('chrome://settings')
	})
})

describe('legacy OPEN_HUB external handler', () => {
	it('preserves the localhost launcher flow after the same sender validation', async () => {
		const openHub = vi.fn().mockResolvedValue(undefined)
		const removeTab = vi.fn().mockResolvedValue(undefined)
		const handler = createLegacyOpenHubExternalHandler({ openHub, removeTab })
		const localhostSender = sender({
			url: 'http://localhost:4800/launcher',
			tab: { id: 7, url: 'http://localhost:4800/launcher' } as chrome.tabs.Tab,
		})

		await expect(
			handler.handleExternalMessage({ type: 'OPEN_HUB', wsPort: 8123 }, localhostSender)
		).resolves.toEqual({ ok: true })
		expect(openHub).toHaveBeenCalledWith(8123)
		expect(removeTab).toHaveBeenCalledWith(7)
	})

	it('rejects an OPEN_HUB request from an untrusted sender', async () => {
		const openHub = vi.fn().mockResolvedValue(undefined)
		const removeTab = vi.fn().mockResolvedValue(undefined)
		const handler = createLegacyOpenHubExternalHandler({ openHub, removeTab })
		const hostileSender = sender({
			url: 'https://attacker.example/',
			tab: { id: 42, url: 'https://attacker.example/' } as chrome.tabs.Tab,
		})

		await expect(
			handler.handleExternalMessage({ type: 'OPEN_HUB', wsPort: 8123 }, hostileSender)
		).resolves.toBeUndefined()
		expect(openHub).not.toHaveBeenCalled()
		expect(removeTab).not.toHaveBeenCalled()
	})

	it('keeps OPEN_HUB successful when best-effort launcher tab removal fails', async () => {
		const openHub = vi.fn().mockResolvedValue(undefined)
		const removeTab = vi.fn().mockRejectedValue(new Error('No tab with id: 7'))
		const handler = createLegacyOpenHubExternalHandler({ openHub, removeTab })
		const localhostSender = sender({
			url: 'http://localhost:4800/launcher',
			tab: { id: 7, url: 'http://localhost:4800/launcher' } as chrome.tabs.Tab,
		})

		await expect(
			handler.handleExternalMessage({ type: 'OPEN_HUB', wsPort: 8123 }, localhostSender)
		).resolves.toEqual({ ok: true })
		expect(openHub).toHaveBeenCalledWith(8123)
		expect(removeTab).toHaveBeenCalledWith(7)
	})

	it('returns a bounded failure when opening the Hub fails', async () => {
		const openHub = vi.fn().mockRejectedValue(new Error('internal tabs API details'))
		const removeTab = vi.fn().mockResolvedValue(undefined)
		const handler = createLegacyOpenHubExternalHandler({ openHub, removeTab })
		const localhostSender = sender({
			url: 'http://localhost:4800/launcher',
			tab: { id: 7, url: 'http://localhost:4800/launcher' } as chrome.tabs.Tab,
		})

		const response = await handler.handleExternalMessage(
			{ type: 'OPEN_HUB', wsPort: 8123 },
			localhostSender
		)

		expect(response).toEqual({ ok: false, errorCode: 'PAGE_AGENT_OPEN_HUB_FAILED' })
		expect(JSON.stringify(response)).not.toContain('internal tabs API details')
		expect(removeTab).not.toHaveBeenCalled()
	})
})
