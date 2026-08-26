import { afterEach, describe, expect, it, vi } from 'vitest'

import { handleTabControlMessage } from './TabsController.background'

function installChromeMock(overrides: Partial<typeof chrome.tabs> = {}) {
	const tabs = {
		query: vi.fn().mockResolvedValue([{ id: 7, windowId: 3 }]),
		update: vi.fn().mockResolvedValue({ id: 7 }),
		reload: vi.fn().mockResolvedValue(undefined),
		goBack: vi.fn().mockResolvedValue(undefined),
		goForward: vi.fn().mockResolvedValue(undefined),
		captureVisibleTab: vi.fn().mockResolvedValue('data:image/png;base64,abc'),
		group: vi.fn().mockResolvedValue(4),
		...overrides,
	}
	;(globalThis as any).chrome = {
		tabs,
		tabGroups: {},
		runtime: { onConnect: { addListener: vi.fn() } },
	}
	return tabs
}

function dispatch(action: string, payload: any = {}) {
	return new Promise<any>((resolve) => {
		const asyncResponse = handleTabControlMessage(
			{ type: 'TAB_CONTROL', action: action as any, payload },
			{} as chrome.runtime.MessageSender,
			resolve
		)
		expect(asyncResponse).toBe(true)
	})
}

describe('handleTabControlMessage tab operations', () => {
	afterEach(() => {
		delete (globalThis as any).chrome
	})

	it('gets the active tab from the last focused window', async () => {
		const tabs = installChromeMock()

		await expect(dispatch('get_active_tab')).resolves.toEqual({
			success: true,
			tab: { id: 7, windowId: 3 },
		})

		expect(tabs.query).toHaveBeenCalledWith({ active: true, lastFocusedWindow: true })
	})

	it('activates, reloads, and navigates tabs through chrome.tabs', async () => {
		const tabs = installChromeMock()

		await expect(dispatch('activate_tab', { tabId: 7 })).resolves.toEqual({
			success: true,
			tabId: 7,
		})
		await expect(dispatch('reload_tab', { tabId: 7 })).resolves.toEqual({ success: true })
		await expect(dispatch('go_back', { tabId: 7 })).resolves.toEqual({ success: true })
		await expect(dispatch('go_forward', { tabId: 7 })).resolves.toEqual({ success: true })

		expect(tabs.update).toHaveBeenCalledWith(7, { active: true })
		expect(tabs.reload).toHaveBeenCalledWith(7)
		expect(tabs.goBack).toHaveBeenCalledWith(7)
		expect(tabs.goForward).toHaveBeenCalledWith(7)
	})

	it('captures the visible tab in the target window', async () => {
		const tabs = installChromeMock()

		await expect(dispatch('capture_visible_tab', { windowId: 3 })).resolves.toEqual({
			success: true,
			dataUrl: 'data:image/png;base64,abc',
		})

		expect(tabs.captureVisibleTab).toHaveBeenCalledWith(3, { format: 'png' })
	})

	it('activates and checks a cross-window target on both sides of a targeted capture', async () => {
		const order: string[] = []
		const tabs = installChromeMock({
			update: vi.fn(async (tabId: number) => { order.push(`activate:${tabId}`); return { id: tabId, windowId: 7 } }),
			query: vi.fn(async () => { order.push('check-active'); return [{ id: 42, windowId: 7 }] }),
			captureVisibleTab: vi.fn(async (windowId: number) => { order.push(`capture:${windowId}`); return 'target-image' }),
		} as unknown as Partial<typeof chrome.tabs>)

		await expect(dispatch('capture_visible_tab', { windowId: 7, tabId: 42 })).resolves.toEqual({
			success: true, dataUrl: 'target-image',
		})
		expect(order).toEqual(['activate:42', 'check-active', 'capture:7', 'check-active'])
		expect(tabs.query).toHaveBeenCalledWith({ active: true, windowId: 7 })
	})

	it('discards a targeted screenshot when the active tab changes during capture', async () => {
		const tabs = installChromeMock({
			update: vi.fn().mockResolvedValue({ id: 42, windowId: 7 }),
			query: vi.fn()
				.mockResolvedValueOnce([{ id: 42, windowId: 7 }])
				.mockResolvedValueOnce([{ id: 8, windowId: 7 }]),
			captureVisibleTab: vi.fn().mockResolvedValue('must-not-be-returned'),
		} as Partial<typeof chrome.tabs>)

		await expect(dispatch('capture_visible_tab', { windowId: 7, tabId: 42 })).resolves.toEqual({
			error: 'DISCORD_TARGET_CHANGED',
		})
		expect(tabs.captureVisibleTab).toHaveBeenCalledOnce()
	})

	it('returns tab group creation failures without writing extension errors', async () => {
		const tabs = installChromeMock({
			group: vi.fn().mockRejectedValue(new Error('Tabs cannot be edited right now')),
		} as Partial<typeof chrome.tabs>)
		const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

		await expect(dispatch('create_tab_group', { tabIds: [7], windowId: 3 })).resolves.toEqual({
			error: 'Tabs cannot be edited right now',
		})

		expect(tabs.group).toHaveBeenCalledWith({
			tabIds: [7],
			createProperties: { windowId: 3 },
		})
		expect(errorSpy).not.toHaveBeenCalled()
	})
})
