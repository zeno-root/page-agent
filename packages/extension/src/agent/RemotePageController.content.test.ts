// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
	createConfirmationReplayCache,
	createDiscordActionProofRegistry,
	initPageController,
} from './RemotePageController.content'

const pageControllerState = vi.hoisted(() => ({
	instances: [] as { disposed: boolean }[],
	clicks: 0,
	targetElement: null as HTMLElement | null,
	throwOnConstruct: false,
	throwOnDispose: false,
	rejectOnDispose: false,
	rejectOnHideMask: false,
}))

vi.mock('@page-agent/page-controller', () => {
	class PageController {
		disposed = false
		selectorMap = new Map<number, { ref: HTMLElement }>()

		constructor() {
			if (pageControllerState.throwOnConstruct) {
				throw new Error('Extension context invalidated.')
			}
			pageControllerState.instances.push(this)
		}

		initMask() {}

		async showMask() {}

		async hideMask() {
			if (pageControllerState.rejectOnHideMask) {
				throw new Error("Cannot read properties of undefined (reading 'local')")
			}
		}

		async cleanUpHighlights() {}

		dispose() {
			if (pageControllerState.throwOnDispose) {
				throw new Error('Extension context invalidated.')
			}
			if (pageControllerState.rejectOnDispose) {
				return Promise.reject(new Error('Extension context invalidated.'))
			}
			this.disposed = true
		}

		async getBrowserState() {
			if (pageControllerState.targetElement) {
				this.selectorMap.set(4, { ref: pageControllerState.targetElement })
			}
			const label = pageControllerState.targetElement?.getAttribute('aria-label')
			const text = pageControllerState.targetElement?.textContent || 'Delete Message'
			const attributes = label ? ` aria-label="${label}"` : ''
			return { url: location.href, title: 'Example', header: '', content: `[4]<button${attributes}>${text}</button>`, footer: '' }
		}

		async clickElement() {
			pageControllerState.clicks += 1
			return { success: true, message: 'clicked' }
		}
	}

	return { PageController }
})

function installChromeMock() {
	let listener: ((message: any, sender: any, sendResponse: any) => true | undefined) | null = null
	const sendMessage = vi.fn(async () => ({ tabId: 7, pageControlSecret: 'content-secret-1' }))
	const get = vi.fn(async (key: string) => {
		const values: Record<string, unknown> = {
			agentHeartbeat: Date.now(),
			currentTabId: 7,
			isAgentRunning: true,
		}
		return { [key]: values[key] }
	})
	const addListener = vi.fn((callback) => {
		listener = callback
	})

	;(globalThis as any).chrome = {
		runtime: {
			id: 'extension-id',
			onMessage: { addListener },
			sendMessage,
		},
		storage: { local: { get } },
	}

	return {
		addListener,
		get,
		get listener() {
			return listener
		},
		sendMessage,
	}
}

describe('RemotePageController content script runtime guards', () => {
	afterEach(() => {
		vi.restoreAllMocks()
		vi.useRealTimers()
		delete (globalThis as any).chrome
		pageControllerState.instances = []
		pageControllerState.clicks = 0
		pageControllerState.targetElement = null
		;(window as any).happyDOM.setURL('https://example.test/')
		pageControllerState.throwOnConstruct = false
		pageControllerState.throwOnDispose = false
		pageControllerState.rejectOnDispose = false
		pageControllerState.rejectOnHideMask = false
	})

	it('skips startup when extension runtime APIs are unavailable', () => {
		vi.useFakeTimers()
		const setIntervalSpy = vi.spyOn(window, 'setInterval')
		;(globalThis as any).chrome = {}

		expect(() => initPageController()).not.toThrow()

		expect(setIntervalSpy).not.toHaveBeenCalled()
	})

	it('returns a controlled error when PageController creation sees an invalidated context', () => {
		const chromeMock = installChromeMock()
		initPageController()
		pageControllerState.throwOnConstruct = true

		const sendResponse = vi.fn()

		expect(() =>
			chromeMock.listener?.({ type: 'PAGE_CONTROL', action: 'get_browser_state' }, {}, sendResponse)
		).not.toThrow()
		expect(sendResponse).toHaveBeenCalledWith({
			error: 'Extension context invalidated.',
			success: false,
		})
	})

	it('describes the exact indexed Discord target before a mutation is classified', async () => {
		const chromeMock = installChromeMock()
		initPageController()
		const sendResponse = vi.fn()
		chromeMock.listener?.({
			type: 'PAGE_CONTROL',
			action: 'describe_discord_action',
			payload: { action: 'click_element', payload: [4] },
		}, {}, sendResponse)
		await vi.waitFor(() => {
			expect(sendResponse).toHaveBeenCalledWith(expect.objectContaining({
				success: true,
				targetSummary: '[4]<button>Delete Message</button>',
				targetProof: expect.any(String),
			}))
		})
	})

	it('rejects bare Discord mutations and atomically rejects a DOM target swap/replay', async () => {
		;(window as any).happyDOM.setURL('https://discord.com/channels/1/2')
		pageControllerState.targetElement = document.createElement('button')
		const chromeMock = installChromeMock()
		initPageController()

		const bareResponse = vi.fn()
		chromeMock.listener?.({ type: 'PAGE_CONTROL', action: 'click_element', payload: [4] }, {}, bareResponse)
		expect(bareResponse).toHaveBeenCalledWith({
			success: false, error: 'PAGE_AGENT_CONFIRMATION_REQUIRED',
		})
		expect(pageControllerState.clicks).toBe(0)

		const describeResponse = vi.fn()
		chromeMock.listener?.({
			type: 'PAGE_CONTROL', action: 'describe_discord_action',
			payload: { action: 'click_element', payload: [4] },
		}, {}, describeResponse)
		await vi.waitFor(() => expect(describeResponse).toHaveBeenCalled())
		const proof = describeResponse.mock.calls[0][0].targetProof

		pageControllerState.targetElement = document.createElement('button')
		const swappedResponse = vi.fn()
		chromeMock.listener?.({ type: 'PAGE_CONTROL', action: 'execute_discord_confirmed_action', payload: {
			action: 'click_element', payload: [4], confirmationId: 'confirmation-1', targetProof: proof,
			pageControlSecret: 'content-secret-1',
		} }, {}, swappedResponse)
		await vi.waitFor(() => expect(swappedResponse).toHaveBeenCalledWith(expect.objectContaining({
			success: false, error: 'PAGE_AGENT_CONFIRMATION_TARGET_CHANGED',
		})))
		expect(pageControllerState.clicks).toBe(0)

		const currentDescription = vi.fn()
		chromeMock.listener?.({
			type: 'PAGE_CONTROL', action: 'describe_discord_action',
			payload: { action: 'click_element', payload: [4] },
		}, {}, currentDescription)
		await vi.waitFor(() => expect(currentDescription).toHaveBeenCalled())
		const currentProof = currentDescription.mock.calls[0][0].targetProof
		const confirmedMessage = { type: 'PAGE_CONTROL', action: 'execute_discord_confirmed_action', payload: {
			action: 'click_element', payload: [4], confirmationId: 'confirmation-2', targetProof: currentProof,
			pageControlSecret: 'content-secret-1',
		} }
		const successResponse = vi.fn()
		chromeMock.listener?.(confirmedMessage, {}, successResponse)
		await vi.waitFor(() => expect(successResponse).toHaveBeenCalledWith({ success: true, message: 'clicked' }))
		expect(pageControllerState.clicks).toBe(1)
		const replayResponse = vi.fn()
		chromeMock.listener?.(confirmedMessage, {}, replayResponse)
		await vi.waitFor(() => expect(replayResponse).toHaveBeenCalledWith(expect.objectContaining({
			success: false, error: 'PAGE_AGENT_CONFIRMATION_EXPIRED',
		})))
		expect(pageControllerState.clicks).toBe(1)
	})

	it('rejects confirmation when the same Discord element changes accessible meaning', async () => {
		;(window as any).happyDOM.setURL('https://discord.com/channels/1/2')
		const target = document.createElement('button')
		target.textContent = 'Send message'
		target.setAttribute('aria-label', 'Send message')
		document.body.append(target)
		pageControllerState.targetElement = target
		const chromeMock = installChromeMock()
		initPageController()

		const describeResponse = vi.fn()
		chromeMock.listener?.({
			type: 'PAGE_CONTROL', action: 'describe_discord_action',
			payload: { action: 'click_element', payload: [4] },
		}, {}, describeResponse)
		await vi.waitFor(() => expect(describeResponse).toHaveBeenCalled())
		const proof = describeResponse.mock.calls[0][0].targetProof

		target.textContent = 'Delete channel'
		target.setAttribute('aria-label', 'Delete channel')
		const executeResponse = vi.fn()
		chromeMock.listener?.({ type: 'PAGE_CONTROL', action: 'execute_discord_confirmed_action', payload: {
			action: 'click_element', payload: [4], confirmationId: 'confirmation-semantic-swap', targetProof: proof,
			pageControlSecret: 'content-secret-1',
		} }, {}, executeResponse)

		await vi.waitFor(() => expect(executeResponse).toHaveBeenCalledWith(expect.objectContaining({
			success: false, error: 'PAGE_AGENT_CONFIRMATION_TARGET_CHANGED',
		})))
		expect(pageControllerState.clicks).toBe(0)
	})

	it('rejects a described proof paired with a forged final-document capability', async () => {
		;(window as any).happyDOM.setURL('https://discord.com/channels/1/2')
		pageControllerState.targetElement = document.createElement('button')
		const chromeMock = installChromeMock()
		initPageController()
		const described = vi.fn()
		chromeMock.listener?.({
			type: 'PAGE_CONTROL', action: 'describe_discord_action',
			payload: { action: 'click_element', payload: [4] },
		}, {}, described)
		await vi.waitFor(() => expect(described).toHaveBeenCalled())
		const response = vi.fn()
		chromeMock.listener?.({ type: 'PAGE_CONTROL', action: 'execute_discord_confirmed_action', payload: {
			action: 'click_element', payload: [4], confirmationId: 'forged-confirmation',
			targetProof: described.mock.calls[0][0].targetProof,
			pageControlSecret: 'forged-content-secret',
		} }, {}, response)
		await vi.waitFor(() => expect(response).toHaveBeenCalledWith(expect.objectContaining({
			success: false, error: 'PAGE_AGENT_CONFIRMATION_REQUIRED',
		})))
		expect(pageControllerState.clicks).toBe(0)
	})

	it('does not trust an anchor-shaped mutation without a provably ordinary live link', async () => {
		;(window as any).happyDOM.setURL('https://discord.com/channels/1/2')
		const target = document.createElement('a')
		target.href = 'https://discord.com/channels/1/3'
		target.role = 'button'
		target.textContent = 'Open custom action'
		document.body.append(target)
		pageControllerState.targetElement = target
		const chromeMock = installChromeMock()
		initPageController()
		const response = vi.fn()

		chromeMock.listener?.({
			type: 'PAGE_CONTROL', action: 'describe_discord_action',
			payload: { action: 'click_element', payload: [4] },
		}, {}, response)

		await vi.waitFor(() => expect(response).toHaveBeenCalledWith(expect.objectContaining({
			adapterIntent: null,
		})))
	})

	it('bounds and expires consumed confirmation replay state', () => {
		vi.useFakeTimers()
		const cache = createConfirmationReplayCache(3, 1_000)
		for (let index = 0; index < 20; index += 1) cache.add(`confirmation-${index}`)
		expect(cache.size()).toBe(3)
		expect(cache.has('confirmation-0')).toBe(false)
		expect(cache.has('confirmation-19')).toBe(true)

		vi.advanceTimersByTime(1_001)
		expect(cache.size()).toBe(0)
	})

	it('clears proof timers immediately on consume and revoke', () => {
		vi.useFakeTimers()
		const registry = createDiscordActionProofRegistry()
		const target = document.createElement('button')
		for (let index = 0; index < 20; index += 1) {
			const proof = registry.issue(target, 'click_element', [index], `signature-${index}`)
			expect(registry.consume(proof, 'click_element', [index])).toBe(true)
		}
		expect(registry.size()).toBe(0)
		expect(vi.getTimerCount()).toBe(0)

		const proof = registry.issue(target, 'click_element', [99], 'signature-99')
		expect(registry.revoke(proof)).toBe(true)
		expect(registry.size()).toBe(0)
		expect(vi.getTimerCount()).toBe(0)
	})

	it('swallows context invalidation while disposing a stale page controller', async () => {
		vi.useFakeTimers()
		const chromeMock = installChromeMock()
		initPageController()

		const sendResponse = vi.fn()
		chromeMock.listener?.({ type: 'PAGE_CONTROL', action: 'get_browser_state' }, {}, sendResponse)
		await Promise.resolve()
		expect(pageControllerState.instances).toHaveLength(1)

		chromeMock.get.mockRejectedValueOnce(new Error('Extension context invalidated.'))
		pageControllerState.throwOnDispose = true

		await expect(vi.advanceTimersByTimeAsync(500)).resolves.toBeDefined()
	})

	it('swallows async context invalidation while disposing a stale page controller', async () => {
		vi.useFakeTimers()
		const chromeMock = installChromeMock()
		initPageController()

		const sendResponse = vi.fn()
		chromeMock.listener?.({ type: 'PAGE_CONTROL', action: 'get_browser_state' }, {}, sendResponse)
		await Promise.resolve()
		expect(pageControllerState.instances).toHaveLength(1)

		chromeMock.get.mockRejectedValueOnce(new Error('Extension context invalidated.'))
		pageControllerState.rejectOnDispose = true

		await expect(vi.advanceTimersByTimeAsync(500)).resolves.toBeDefined()
		await Promise.resolve()
	})

	it('stops polling when async mask cleanup sees invalidated storage', async () => {
		vi.useFakeTimers()
		const chromeMock = installChromeMock()
		initPageController()

		const sendResponse = vi.fn()
		chromeMock.listener?.({ type: 'PAGE_CONTROL', action: 'get_browser_state' }, {}, sendResponse)
		await Promise.resolve()
		expect(pageControllerState.instances).toHaveLength(1)

		chromeMock.get.mockImplementation(async (key: string) => {
			const values: Record<string, unknown> = {
				agentHeartbeat: Date.now(),
				currentTabId: 7,
				isAgentRunning: false,
			}
			return { [key]: values[key] }
		})
		pageControllerState.rejectOnHideMask = true

		await expect(vi.advanceTimersByTimeAsync(500)).resolves.toBeDefined()
	})
})
