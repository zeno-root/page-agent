import { Window } from 'happy-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
	createDiscordTargetRegistry,
	isDiscordSessionsScanMessage,
	observeDiscordSessionIndex,
} from './DiscordSessionIndex'
import { containsUrlLikeText } from './DiscordUrlPolicy'

function discordDocument(body: string) {
	const window = new Window({ url: 'https://discord.com/channels/123/456' })
	window.document.body.innerHTML = body
	return window
}

function createRefFactory() {
	let next = 0
	return () => `opaque_${++next}`
}

function sessionFixture() {
	return discordDocument(`
		<section class="panels_v1">
			<img class="avatar_v1" src="https://cdn.discordapp.com/avatars/1/me.png">
			<span class="displayName_v1">Visible Account</span>
			<span class="username_v1">visible_account</span>
		</section>
		<aside class="sidebar_v1">
			<div class="guildName_v1">Internal</div>
			<div data-list-item-id="private-channels___999999999" class="channel_v1 modeUnread_v1" aria-label="Direct Message with Alpha">
				<img class="avatar_v1" src="https://cdn.discordapp.com/avatars/2/alpha.png">
				<span class="name_v1">Alpha</span>
				<span class="subtext_v1">Latest visible DM</span>
				<time class="time_v1">10:24</time>
				<a href="https://discord.com/channels/@me/999999999">raw href sentinel</a>
			</div>
			<div data-list-item-id="private-channels___hidden" class="channel_v1" hidden>
				<span class="name_v1">hidden DM sentinel</span>
			</div>
			<div data-list-item-id="private-channels___group" class="channel_v1" aria-label="Group DM">
				<img class="avatar_v1" src="https://cdn.discordapp.com/avatars/3/bravo.png">
				<img class="avatar_v1" src="https://cdn.discordapp.com/avatars/4/charlie.png">
				<span class="name_v1">group DM sentinel</span>
				<a href="https://discord.com/channels/@me/888888888">group raw href sentinel</a>
			</div>
			<div data-list-item-id="channels___general" data-channel-type="text" class="channel_v1 modeUnread_v1">
				<span class="name_v1">general</span>
				<span class="subtext_v1">channel message body sentinel</span>
				<a href="https://discord.com/channels/123/456">channel raw href sentinel</a>
			</div>
			<div data-list-item-id="channels___voice" data-channel-type="voice" class="channel_v1">
				<span class="name_v1">Daily standup</span>
			</div>
		</aside>
	`)
}

describe('observeDiscordSessionIndex', () => {
	beforeEach(() => {
		vi.useFakeTimers()
		vi.setSystemTime(new Date('2026-08-17T08:09:10.000Z'))
	})

	afterEach(() => {
		vi.useRealTimers()
	})

	it('indexes only visible DM metadata and channel navigation without channel previews or hrefs', () => {
		const window = sessionFixture()
		const createRef = createRefFactory()
		const registry = createDiscordTargetRegistry(createRef)

		const snapshot = observeDiscordSessionIndex(window.document as unknown as Document, {
			generation: 4,
			registry,
		})

		expect(snapshot).toMatchObject({
			generation: 4,
			accountSummary: {
				username: 'visible_account',
				displayName: 'Visible Account',
				avatarUrl: 'https://cdn.discordapp.com/avatars/1/me.png',
			},
			observedAt: '2026-08-17T08:09:10.000Z',
		})
		expect(snapshot.directMessages).toEqual([
			expect.objectContaining({
				targetRef: 'dm_opaque_1',
				displayName: 'Alpha',
				lastVisibleMessage: 'Latest visible DM',
				visibleTime: '10:24',
				unread: true,
			}),
		])
		expect(snapshot.directMessages[0]?.targetRef).toMatch(/^dm_[A-Za-z0-9_-]+$/)
		expect(registry.resolveFriend(snapshot.directMessages[0]!.targetRef)).not.toBeNull()
		expect(snapshot.channels).toEqual([
			{
				guildName: 'Internal',
				channelName: 'general',
				type: 'text',
				unread: true,
				observedAt: '2026-08-17T08:09:10.000Z',
			},
			{
				guildName: 'Internal',
				channelName: 'Daily standup',
				type: 'voice',
				unread: false,
				observedAt: '2026-08-17T08:09:10.000Z',
			},
		])
		const serialized = JSON.stringify(snapshot)
		expect(serialized).not.toContain('hidden DM sentinel')
		expect(serialized).not.toContain('channel message body sentinel')
		expect(serialized).not.toContain('raw href sentinel')
		expect(serialized).not.toContain('group DM sentinel')
		expect(serialized).not.toContain('/channels/')
	})

	it('bounds labels and DM previews before returning them across the extension boundary', () => {
		const longName = 'N'.repeat(160)
		const longPreview = 'P'.repeat(300)
		const window = discordDocument(`
			<section class="panels_v1"><span class="displayName_v1">${longName}</span></section>
			<div data-list-item-id="private-channels___999999999" class="channel_v1" aria-label="Direct Message with Alpha">
				<img class="avatar_v1" src="https://cdn.discordapp.com/avatars/2/alpha.png">
				<span class="name_v1">${longName}</span>
				<span class="subtext_v1">${longPreview}</span>
				<a href="https://discord.com/channels/@me/999999999">Alpha direct DM</a>
			</div>
		`)
		const createRef = createRefFactory()

		const snapshot = observeDiscordSessionIndex(window.document as unknown as Document, {
			generation: 7,
			registry: createDiscordTargetRegistry(createRef),
		})

		expect(snapshot.accountSummary.displayName).toHaveLength(128)
		expect(snapshot.directMessages[0]?.displayName).toHaveLength(128)
		expect(snapshot.directMessages[0]?.lastVisibleMessage).toHaveLength(256)
	})

	it('registers only rows whose production direct-message evidence agrees on identity and accessibility', () => {
		const window = discordDocument(`
			<div data-list-item-id="private-channels___100" class="channel_v1" aria-label="Direct Message with Alpha">
				<img class="avatar_v1" src="https://cdn.discordapp.com/avatars/2/alpha.png"><span class="name_v1">Alpha</span>
				<a href="https://discord.com/channels/@me/100">Alpha</a>
			</div>
			<div data-list-item-id="private-channels___101" class="channel_v1" aria-label="Direct Message with Mismatch">
				<img class="avatar_v1" src="https://cdn.discordapp.com/avatars/2/mismatch.png"><span class="name_v1">Mismatch</span>
				<a href="https://discord.com/channels/@me/999">Mismatch</a>
			</div>
			<div data-list-item-id="private-channels___102" class="channel_v1">
				<img class="avatar_v1" src="https://cdn.discordapp.com/avatars/2/nolabel.png"><span class="name_v1">No label</span>
				<a href="https://discord.com/channels/@me/102">No label</a>
			</div>
			<div data-list-item-id="private-channels___103" class="channel_v1" aria-label="Group Direct Message">
				<img class="avatar_v1" src="https://cdn.discordapp.com/avatars/2/group.png"><span class="name_v1">Group</span>
				<a href="https://discord.com/channels/@me/103">Group</a>
			</div>
			<div data-list-item-id="private-channels___104" class="channel_v1" aria-label="Unknown direct message">
				<img class="avatar_v1" src="https://cdn.discordapp.com/avatars/2/unknown.png"><span class="name_v1">Unknown</span>
				<a href="https://discord.com/channels/@me/104">Unknown</a>
			</div>
			<div data-list-item-id="private-channels___105" class="channel_v1" title="私信 Alpha">
				<img class="avatar_v1" src="https://cdn.discordapp.com/avatars/2/one.png"><img class="avatar_v1" src="https://cdn.discordapp.com/avatars/2/two.png"><span class="name_v1">Multiple</span>
				<a href="https://discord.com/channels/@me/105">Multiple</a>
			</div>
			<div data-list-item-id="private-channels___106" class="channel_v1" title="私信 Beta">
				<img class="avatar_v1" src="https://cdn.discordapp.com/avatars/2/beta.png"><span class="name_v1">Beta</span>
				<a href="https://discord.com/channels/@me/106">Beta</a>
			</div>
		`)
		const registry = createDiscordTargetRegistry(createRefFactory())
		const snapshot = observeDiscordSessionIndex(window.document as unknown as Document, { generation: 4, registry })

		expect(snapshot.directMessages.map((message) => message.displayName)).toEqual(['Alpha', 'Beta'])
		expect(registry.resolveFriend(snapshot.directMessages[0]!.targetRef)).not.toBeNull()
	})

	it('indexes current Discord uid-scoped anchor rows without weakening channel-id agreement', () => {
		const window = discordDocument(`
			<a data-list-item-id="private-channels-uid_22___100" class="link_v2" aria-label="Direct Message with Alpha" href="https://discord.com/channels/@me/100">
				<img class="avatar_v2" src="https://cdn.discordapp.com/avatars/2/alpha.png"><span class="name_v2">Alpha</span>
			</a>
			<a data-list-item-id="private-channels-uid_22___101" class="link_v2" aria-label="Direct Message with Mismatch" href="https://discord.com/channels/@me/999">
				<img class="avatar_v2" src="https://cdn.discordapp.com/avatars/2/mismatch.png"><span class="name_v2">Mismatch</span>
			</a>
			<a data-list-item-id="private-channels-uid_bad___102" class="link_v2" aria-label="Direct Message with Malformed" href="https://discord.com/channels/@me/102">
				<img class="avatar_v2" src="https://cdn.discordapp.com/avatars/2/malformed.png"><span class="name_v2">Malformed</span>
			</a>
		`)
		const registry = createDiscordTargetRegistry(createRefFactory())
		const snapshot = observeDiscordSessionIndex(window.document as unknown as Document, { generation: 5, registry })

		expect(snapshot.directMessages.map((message) => message.displayName)).toEqual(['Alpha'])
		expect(registry.resolveFriend(snapshot.directMessages[0]!.targetRef)).not.toBeNull()
	})

	it('accepts a rendered aria-hidden decorative wrapper while rejecting a visually hidden wrapper', () => {
		const window = discordDocument(`
			<a data-list-item-id="private-channels-uid_22___100" class="link_v2" aria-label="Direct Message with Alpha" href="https://discord.com/channels/@me/100">
				<div aria-hidden="true"><span><img aria-hidden="true" class="avatar_v2" src="https://cdn.discordapp.com/avatars/2/alpha.png"></span></div><span class="name_v2">Alpha</span>
			</a>
			<a data-list-item-id="private-channels-uid_22___101" class="link_v2" aria-label="Direct Message with Hidden" href="https://discord.com/channels/@me/101">
				<div hidden><img class="avatar_v2" src="https://cdn.discordapp.com/avatars/2/hidden.png"></div><span class="name_v2">Hidden</span>
			</a>
		`)
		const registry = createDiscordTargetRegistry(createRefFactory())
		const snapshot = observeDiscordSessionIndex(window.document as unknown as Document, { generation: 6, registry })

		expect(snapshot.directMessages.map((message) => message.displayName)).toEqual(['Alpha'])
		expect(snapshot.directMessages[0]?.avatarUrl).toBe('https://cdn.discordapp.com/avatars/2/alpha.png')
		expect(registry.resolveFriend(snapshot.directMessages[0]!.targetRef)).not.toBeNull()
	})

	it('redacts URL-like values from every session snapshot text field before the runtime boundary', () => {
		const window = discordDocument(`
			<section class="panels_v1"><span class="displayName_v1">ftp://account.example/profile</span><span class="username_v1">custom:account</span></section>
			<div class="guildName_v1">//guild.example/path</div>
			<div data-list-item-id="private-channels___100" class="channel_v1" aria-label="直接消息 Alpha">
				<img class="avatar_v1" src="https://cdn.discordapp.com/avatars/2/alpha.png"><span class="name_v1">www.friend.example</span><span class="subtext_v1">[preview](https://preview.example/x)</span><time class="time_v1">192.0.2.44/path</time><a href="https://discord.com/channels/@me/100">Alpha</a>
			</div>
			<div data-list-item-id="channels___general" class="channel_v1"><span class="name_v1">mailto:channel@example.test</span></div>
		`)
		const snapshot = observeDiscordSessionIndex(window.document as unknown as Document, {
			generation: 4, registry: createDiscordTargetRegistry(createRefFactory()),
		})
		const textFields = [
			snapshot.accountSummary.username,
			snapshot.accountSummary.displayName,
			...snapshot.directMessages.flatMap((message) => [message.displayName, message.lastVisibleMessage, message.visibleTime]),
			...snapshot.channels.flatMap((channel) => [channel.guildName, channel.channelName]),
		]
		for (const value of textFields) if (value !== null) expect(containsUrlLikeText(value)).toBe(false)
	})

	it('keeps the opaque target reference stable across scans while the same friend row remains mounted', () => {
		const window = sessionFixture()
		const createRef = createRefFactory()
		const registry = createDiscordTargetRegistry(createRef)
		const document = window.document as unknown as Document

		const first = observeDiscordSessionIndex(document, { generation: 1, registry })
		const second = observeDiscordSessionIndex(document, { generation: 2, registry })

		expect(first.directMessages[0]?.targetRef).toBe('dm_opaque_1')
		expect(second.directMessages[0]?.targetRef).toBe(first.directMessages[0]?.targetRef)
		expect(registry.resolveFriend(second.directMessages[0]!.targetRef)).not.toBeNull()
	})

	it('clears prior opaque targets when generation changes and rejects rows removed from the document', () => {
		const window = sessionFixture()
		const createRef = createRefFactory()
		const registry = createDiscordTargetRegistry(createRef)
		const document = window.document as unknown as Document
		const first = observeDiscordSessionIndex(document, { generation: 1, registry })
		const firstRef = first.directMessages[0]?.targetRef
		expect(firstRef).toBe('dm_opaque_1')
		expect(registry.resolve(firstRef!)).not.toBeNull()

		const detached = document.querySelector('[data-list-item-id="private-channels___999999999"]')!
		detached.remove()
		expect(registry.resolve(firstRef!)).toBeNull()
		const second = observeDiscordSessionIndex(document, { generation: 2, registry })

		expect(registry.generation).toBe(2)
		expect(registry.resolve(firstRef!)).toBeNull()
		expect(second.directMessages).toEqual([])
	})
})

describe('Discord session scan message contract', () => {
	it('rejects an otherwise valid session scan request with an extra runtime key', () => {
		expect(isDiscordSessionsScanMessage({
			type: 'DISCORD_SESSIONS_SCAN_V1', generation: 4, extra: 'not allowed',
		})).toBe(false)
	})
})
