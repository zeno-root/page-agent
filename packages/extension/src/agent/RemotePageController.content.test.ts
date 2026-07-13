// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'

import { initPageController } from './RemotePageController.content'

const pageControllerState = vi.hoisted(() => ({
	instances: [] as { disposed: boolean }[],
	throwOnConstruct: false,
	throwOnDispose: false,
	rejectOnDispose: false,
	rejectOnHideMask: false,
	showMaskCalls: 0,
}))

vi.mock('@page-agent/page-controller', () => {
	class PageController {
		disposed = false

		constructor() {
			if (pageControllerState.throwOnConstruct) {
				throw new Error('Extension context invalidated.')
			}
			pageControllerState.instances.push(this)
		}

		initMask() {}

		async showMask() {
			pageControllerState.showMaskCalls += 1
		}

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
			return { url: 'https://example.test/', title: 'Example', header: '', content: '', footer: '' }
		}
	}

	return { PageController }
})

function installChromeMock() {
	let listener: ((message: any, sender: any, sendResponse: any) => true | undefined) | null = null
	let agentRunning = true
	const sendMessage = vi.fn(async () => ({ tabId: 7 }))
	const get = vi.fn(async (key: string) => {
		const values: Record<string, unknown> = {
			agentHeartbeat: Date.now(),
			currentTabId: 7,
			isAgentRunning: agentRunning,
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
		setAgentRunning(value: boolean) {
			agentRunning = value
		},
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
		pageControllerState.throwOnConstruct = false
		pageControllerState.throwOnDispose = false
		pageControllerState.rejectOnDispose = false
		pageControllerState.rejectOnHideMask = false
		pageControllerState.showMaskCalls = 0
		document.body.innerHTML = ''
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

	it('keeps only the official platform stop control above the running mask', async () => {
		vi.useFakeTimers()
		;(window as any).happyDOM.setURL('http://127.0.0.1:4800/index.html')
		document.body.innerHTML = `
			<button id="pageAgentRunTaskBtn">停止</button>
			<button id="pageAgentRefreshBtn">刷新</button>
		`
		const chromeMock = installChromeMock()
		initPageController()

		await vi.advanceTimersByTimeAsync(500)

		expect(pageControllerState.showMaskCalls).toBe(1)
		expect(document.querySelector<HTMLElement>('#pageAgentRunTaskBtn')?.style.zIndex).toBe(
			'2147483642'
		)
		expect(document.querySelector<HTMLElement>('#pageAgentRefreshBtn')?.style.zIndex).toBe('')

		chromeMock.setAgentRunning(false)
		await vi.advanceTimersByTimeAsync(500)
		expect(document.querySelector<HTMLElement>('#pageAgentRunTaskBtn')?.style.zIndex).toBe('')
	})

	it('continues blocking user input on ordinary target pages while an agent is running', async () => {
		vi.useFakeTimers()
		;(window as any).happyDOM.setURL('https://example.test/')
		installChromeMock()
		initPageController()

		await vi.advanceTimersByTimeAsync(500)

		expect(pageControllerState.showMaskCalls).toBe(1)
	})
})
