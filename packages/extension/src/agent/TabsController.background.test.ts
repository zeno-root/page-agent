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
		tabGroups: { update: vi.fn().mockResolvedValue(undefined) },
		runtime: { onConnect: { addListener: vi.fn() } },
	}
	return tabs
}

function dispatch(
	action: string,
	payload: any = {},
	handler: typeof handleTabControlMessage = handleTabControlMessage
) {
	return new Promise<any>((resolve) => {
		const asyncResponse = handler(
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

	it('redacts tab group titles before writing background debug logs', async () => {
		installChromeMock()
		const secretTask = 'QA-SENSITIVE-PROMPT-8f0d6b'
		const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {})
		vi.resetModules()
		const { handleTabControlMessage: freshHandler } = await import('./TabsController.background')

		await expect(
			dispatch(
				'update_tab_group',
				{ groupId: 4, properties: { title: secretTask, color: 'blue', collapsed: false } },
				freshHandler
			)
		).resolves.toEqual({ success: true })

		expect(JSON.stringify(debugSpy.mock.calls)).not.toContain(secretTask)
	})
})
