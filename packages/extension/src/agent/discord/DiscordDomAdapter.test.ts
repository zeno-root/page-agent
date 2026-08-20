import { Window } from 'happy-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { observeDiscordDocument } from './DiscordDomAdapter'

const OBSERVED_KEYS = [
	'adapterVersion',
	'avatarUrl',
	'channelName',
	'displayName',
	'guildName',
	'loginState',
	'observedAt',
	'origin',
	'pageType',
	'safePath',
	'scanStatus',
	'username',
].sort()

function discordDocument(url: string, body: string) {
	const window = new Window({ url })
	window.document.body.innerHTML = body
	return window
}

function observe(window: Window) {
	return observeDiscordDocument(
		window.document as unknown as Document,
		window.location as unknown as Location
	)
}

function identityPanel() {
	return `
		<section class="panels_v1">
			<button class="avatarWrapper_v1"><img class="avatar_v1" src="https://cdn.discordapp.com/avatars/123/avatar.png?size=80"></button>
			<div class="nameTag_v1">
				<span class="displayName_v1">Alice Visible</span>
				<span class="username_v1">alice.user</span>
			</div>
		</section>
	`
}

describe('observeDiscordDocument', () => {
	beforeEach(() => {
		vi.useFakeTimers()
		vi.setSystemTime(new Date('2026-08-14T08:09:10.000Z'))
	})

	afterEach(() => {
		vi.useRealTimers()
	})

	it('returns only visible identity and navigation chrome for a channel page', () => {
		const window = discordDocument(
			'https://discord.com/channels/111111/222222?jump=333333#message-444444',
			`${identityPanel()}
			<header class="titleWrapper_v1">
				<span class="guildName_v1">Product Guild</span>
				<h1 class="channelName_v1">launch-room</h1>
			</header>
			<main class="messagesWrapper_v1">
				<article>MESSAGE_SECRET_7dca</article>
				<textarea>COMPOSER_SECRET_119a</textarea>
			</main>`
		)

		const observed = observe(window)

		expect(Object.keys(observed).sort()).toEqual(OBSERVED_KEYS)
		expect(observed).toEqual({
			adapterVersion: 'discord-dom-v1',
			avatarUrl: 'https://cdn.discordapp.com/avatars/123/avatar.png?size=80',
			channelName: 'launch-room',
			displayName: 'Alice Visible',
			guildName: 'Product Guild',
			loginState: 'logged-in',
			observedAt: '2026-08-14T08:09:10.000Z',
			origin: 'https://discord.com',
			pageType: 'channel',
			safePath: '/app/channel',
			scanStatus: 'ready',
			username: 'alice.user',
		})
		expect(JSON.stringify(observed)).not.toContain('111111')
		expect(JSON.stringify(observed)).not.toContain('222222')
		expect(JSON.stringify(observed)).not.toContain('333333')
		expect(JSON.stringify(observed)).not.toContain('444444')
		expect(JSON.stringify(observed)).not.toContain('MESSAGE_SECRET_7dca')
		expect(JSON.stringify(observed)).not.toContain('COMPOSER_SECRET_119a')
	})

	it('recognizes a direct-message page without inventing a guild', () => {
		const window = discordDocument(
			'https://discord.com/channels/@me/998877',
			`${identityPanel()}
			<header class="titleWrapper_v2">
				<h1 class="channelName_v2">Bob Example</h1>
			</header>`
		)

		expect(observe(window)).toMatchObject({
			pageType: 'dm',
			safePath: '/app/direct-message',
			guildName: null,
			channelName: 'Bob Example',
			loginState: 'logged-in',
			scanStatus: 'ready',
		})
	})

	it('uses one rendered decorative Discord CDN avatar when current identity text classes are absent', () => {
		const window = discordDocument(
			'https://discord.com/channels/@me/998877',
			`<section class="panels_v2">
				<div aria-hidden="true"><span><img aria-hidden="true" class="avatar_v2" src="https://cdn.discordapp.com/avatars/123/current.png"></span></div>
			</section>
			<header class="titleWrapper_v2"><h1 class="channelName_v2">Friend</h1></header>`
		)

		expect(observe(window)).toMatchObject({
			pageType: 'dm',
			loginState: 'logged-in',
			username: null,
			displayName: null,
			avatarUrl: 'https://cdn.discordapp.com/avatars/123/current.png',
		})
	})

	it('reads the current Discord account title from the 2026 account panel structure', () => {
		const window = discordDocument(
			'https://discord.com/channels/@me/998877',
			`<section class="panels_37e49">
				<div class="accountPopoutButtonWrapper_37e49">
					<div class="nameTag_37e49">
						<div class="panelTitleContainer_37e49">
							<div class="text-md-medium title_b6c092"> Visible Account </div>
						</div>
					</div>
					<button class="avatarWrapper_v2"><img class="avatar_v2" src="https://cdn.discordapp.com/avatars/123/current.png"></button>
				</div>
			</section>
			<header class="titleWrapper_v2"><h1 class="channelName_v2">Friend</h1></header>`
		)

		expect(observe(window)).toMatchObject({
			pageType: 'dm',
			loginState: 'logged-in',
			displayName: 'Visible Account',
		})
	})

	it('recognizes the settings navigation layer without reading settings content', () => {
		const window = discordDocument(
			'https://discord.com/channels/@me',
			`${identityPanel()}
			<div role="dialog" class="standardSidebarView_v1">
				<nav aria-label="User Settings"><div class="sidebarRegion_v1">Settings navigation</div></nav>
				<section class="contentRegion_v1">PRIVATE_SETTING_VALUE_8801</section>
			</div>`
		)

		const observed = observe(window)

		expect(observed).toMatchObject({
			pageType: 'settings',
			safePath: '/app/settings',
			guildName: null,
			channelName: null,
			loginState: 'logged-in',
			scanStatus: 'ready',
		})
		expect(JSON.stringify(observed)).not.toContain('PRIVATE_SETTING_VALUE_8801')
	})

	it('reports the public login shell as logged out', () => {
		const window = discordDocument(
			'https://discord.com/login?redirect_to=%2Fchannels%2F111%2F222',
			`<main><form class="authBox_v1"><input name="login"><input type="password"></form></main>`
		)

		expect(observe(window)).toEqual({
			adapterVersion: 'discord-dom-v1',
			avatarUrl: null,
			channelName: null,
			displayName: null,
			guildName: null,
			loginState: 'logged-out',
			observedAt: '2026-08-14T08:09:10.000Z',
			origin: 'https://discord.com',
			pageType: 'login',
			safePath: '/login',
			scanStatus: 'ready',
			username: null,
		})
	})

	it('marks an unknown Discord layout unsupported instead of scanning arbitrary content', () => {
		const window = discordDocument(
			'https://discord.com/channels/111/222',
			`<main><article>UNKNOWN_LAYOUT_SECRET_5012</article><input value="INPUT_SECRET_2993"></main>`
		)

		const observed = observe(window)

		expect(observed).toMatchObject({
			pageType: 'unknown',
			safePath: '/unknown',
			loginState: 'unknown',
			scanStatus: 'unsupported',
			username: null,
			displayName: null,
			avatarUrl: null,
			guildName: null,
			channelName: null,
		})
		expect(JSON.stringify(observed)).not.toContain('UNKNOWN_LAYOUT_SECRET_5012')
		expect(JSON.stringify(observed)).not.toContain('INPUT_SECRET_2993')
	})

	it('ignores hidden matching nodes and never touches browser secrets or storage', () => {
		const window = discordDocument(
			'https://discord.com/channels/111/222',
			`<div style="display: none">
				<section class="panels_styledHidden">
					<span class="username_styledHidden">STYLED_HIDDEN_MESSAGE_SECRET</span>
					<span class="displayName_styledHidden">STYLED_HIDDEN_COMPOSER_SECRET</span>
				</section>
			</div>
			<section class="panels_v0" hidden>
				<span class="username_v0">HIDDEN_MESSAGE_SECRET</span>
				<span class="displayName_v0">HIDDEN_COMPOSER_SECRET</span>
			</section>
			${identityPanel()}
			<header class="titleWrapper_v1"><h1 class="channelName_v1">visible-channel</h1></header>
			<div aria-hidden="true"><span class="guildName_v0">HIDDEN_GUILD_SECRET</span></div>`
		)
		Object.defineProperty(window.document, 'cookie', {
			configurable: true,
			get: () => {
				throw new Error('document.cookie must not be read')
			},
		})
		Object.defineProperty(window, 'localStorage', {
			configurable: true,
			get: () => {
				throw new Error('localStorage must not be read')
			},
		})
		Object.defineProperty(window, 'sessionStorage', {
			configurable: true,
			get: () => {
				throw new Error('sessionStorage must not be read')
			},
		})
		Object.defineProperty(window, 'indexedDB', {
			configurable: true,
			get: () => {
				throw new Error('indexedDB must not be read')
			},
		})

		const observed = observe(window)

		expect(observed.username).toBe('alice.user')
		expect(observed.channelName).toBe('visible-channel')
		expect(JSON.stringify(observed)).not.toMatch(/HIDDEN_(?:MESSAGE|COMPOSER|GUILD)_SECRET/)
	})

	it('collects only visible text nodes inside a matched chrome element', () => {
		const window = discordDocument(
			'https://discord.com/channels/111/222',
			`<section class="panels_v1">
				<span class="username_v1">alice.user<span hidden>hidden@example.com</span></span>
				<span class="displayName_v1">Alice<span aria-hidden="true">OAUTH_TOKEN_BAIT</span> Visible</span>
			</section>
			<header class="titleWrapper_v1">
				<span class="guildName_v1">Product<span style="display:none">MESSAGE_BODY_BAIT</span> Guild</span>
				<h1 class="channelName_v1">launch<span style="visibility:hidden">COMPOSER_BAIT</span>-room</h1>
			</header>`
		)

		const observed = observe(window)

		expect(observed).toMatchObject({
			username: 'alice.user',
			displayName: 'Alice Visible',
			guildName: 'Product Guild',
			channelName: 'launch-room',
		})
		expect(JSON.stringify(observed)).not.toMatch(
			/hidden@example\.com|OAUTH_TOKEN_BAIT|MESSAGE_BODY_BAIT|COMPOSER_BAIT/
		)
	})

	it('marks a broad shell unsupported when identity selectors have drifted', () => {
		const window = discordDocument(
			'https://discord.com/channels/111/222',
			`<section class="panels_newVersion">
				<span class="renamedUser_newVersion">DO_NOT_GUESS_USERNAME</span>
				<span class="renamedProfile_newVersion">DO_NOT_GUESS_DISPLAY</span>
			</section>
			<header class="titleWrapper_newVersion">
				<h1 class="channelName_newVersion">launch-room</h1>
			</header>`
		)

		expect(observe(window)).toMatchObject({
			pageType: 'unknown',
			safePath: '/unknown',
			username: null,
			displayName: null,
			avatarUrl: null,
			guildName: null,
			channelName: null,
			loginState: 'unknown',
			scanStatus: 'unsupported',
		})
	})
})
