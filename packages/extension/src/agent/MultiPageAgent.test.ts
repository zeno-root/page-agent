import { describe, expect, it, vi } from 'vitest'

import { DiscordTaskTargetBinding } from './MultiPageAgent'

const READY_TARGET = {
	tabId: 42,
	windowId: 7,
	origin: 'https://discord.com',
	pageType: 'channel',
	safePath: '/app/channel',
	username: 'rowena.studio',
	displayName: 'Rowena',
	avatarUrl: 'https://cdn.discordapp.com/avatars/1/avatar.webp',
	guildName: 'Indofun',
	channelName: 'general',
	loginState: 'logged-in',
	observedAt: '2026-08-14T06:00:00.000Z',
	adapterVersion: 'discord-dom-v1',
	scanStatus: 'ready',
}

describe('DiscordTaskTargetBinding', () => {
	it('freezes task identifiers and ignores later UI selection changes', async () => {
		const selected = { discordConnectionId: 'dc_conn_1', targetTabId: 42 }
		const getSnapshot = vi.fn(async () => ({ ...READY_TARGET }))
		const binding = new DiscordTaskTargetBinding(selected, getSnapshot)

		await binding.freeze()
		selected.discordConnectionId = 'dc_conn_2'
		selected.targetTabId = 99

		expect(binding.context).toEqual({ discordConnectionId: 'dc_conn_1', targetTabId: 42 })
		await expect(binding.assertCurrent()).resolves.toBeUndefined()
		expect(getSnapshot).toHaveBeenLastCalledWith(42)
	})

	it.each([
		['closed tab', null],
		['non Discord origin', { ...READY_TARGET, origin: 'https://example.test' }],
		['changed Discord origin', { ...READY_TARGET, origin: 'https://ptb.discord.com' }],
		['changed visible username', { ...READY_TARGET, username: 'other.user' }],
		['changed visible display name', { ...READY_TARGET, displayName: 'Other User' }],
		['changed visible avatar', { ...READY_TARGET, avatarUrl: 'https://cdn.discordapp.com/avatars/2/other.webp' }],
	])('fails closed with DISCORD_TARGET_CHANGED for %s', async (_name, changed) => {
		const getSnapshot = vi
			.fn()
			.mockResolvedValueOnce({ ...READY_TARGET })
			.mockResolvedValueOnce(changed)
		const binding = new DiscordTaskTargetBinding(
			{ discordConnectionId: 'dc_conn_1', targetTabId: 42 },
			getSnapshot
		)

		await binding.freeze()
		await expect(binding.assertCurrent()).rejects.toMatchObject({ code: 'DISCORD_TARGET_CHANGED' })
	})

	it('rejects a missing or non-HTTPS Discord tab before a task starts', async () => {
		for (const snapshot of [null, { ...READY_TARGET, origin: 'http://discord.com' }]) {
			const binding = new DiscordTaskTargetBinding(
				{ discordConnectionId: null, targetTabId: 42 },
				async () => snapshot
			)
			await expect(binding.freeze()).rejects.toMatchObject({ code: 'DISCORD_TARGET_CHANGED' })
		}
	})

	it('does not treat an avatar rendition query change as an identity change', async () => {
		const getSnapshot = vi
			.fn()
			.mockResolvedValueOnce({
				...READY_TARGET,
				avatarUrl: 'https://cdn.discordapp.com/avatars/1/avatar.webp?size=80',
			})
			.mockResolvedValueOnce({
				...READY_TARGET,
				avatarUrl: 'https://cdn.discordapp.com/avatars/1/avatar.webp?size=160',
			})
		const binding = new DiscordTaskTargetBinding(
			{ discordConnectionId: 'dc_conn_1', targetTabId: 42 },
			getSnapshot
		)

		await binding.freeze()
		await expect(binding.assertCurrent()).resolves.toBeUndefined()
	})
})
