import { describe, expect, it } from 'vitest'

import { classifyDiscordAction } from './DiscordActionClassifier'

describe('classifyDiscordAction', () => {
	it.each([
		['send_message', { action: 'press_key', target: 'Message #general', content: 'hello', key: 'Enter' }],
		['edit_message', { action: 'click_element', target: 'Edit message' }],
		['delete_message', { action: 'click_element', target: 'Delete Message' }],
		['upload_file', { action: 'upload_file', target: 'Upload a File' }],
		['submit_form', { action: 'click_element', target: 'Submit' }],
		['accept_invite', { action: 'click_element', target: 'Accept Invite' }],
		['join_leave_server', { action: 'click_element', target: 'Leave Server' }],
		['settings_change', { action: 'select_option', target: 'Notification Settings' }],
		['member_role_permission', { action: 'click_element', target: 'Manage Roles and Permissions' }],
		['webhook_change', { action: 'click_element', target: 'Delete Webhook' }],
		['adapter_irreversible', { action: 'click_element', target: 'Continue', adapterRisk: 'irreversible' }],
		['other_mutation', { action: 'execute_javascript', target: 'unknown script' }],
	] as const)('classifies %s', (expected, input) => {
		expect(classifyDiscordAction(input)).toBe(expected)
	})

	it.each([
		{ action: 'get_browser_state' },
		{ action: 'extract_page_text' },
		{ action: 'scroll', target: 'message list' },
		{ action: 'hover_element', target: 'message' },
		{ action: 'press_key', key: 'ArrowDown', target: 'message list' },
		{ action: 'click_element', target: 'Expand thread', adapterIntent: 'expand' },
		{ action: 'click_element', target: 'Read channel', adapterIntent: 'navigate' },
	] as const)('allows only explicitly safe read/navigation actions', (input) => {
		expect(classifyDiscordAction(input)).toBe('safe')
	})

	it('fails closed for an unknown potentially writing action', () => {
		expect(classifyDiscordAction({ action: 'custom_dom_action', target: 'Mystery control' })).toBe(
			'other_mutation'
		)
	})

	it('classifies the dedicated direct-message send adapter action as a send mutation', () => {
		expect(classifyDiscordAction({ action: 'send_discord_direct_message' })).toBe('send_message')
	})

	it.each([
		['accept_invite', '<a href=/invite>Accept Invite</a>'],
		['delete_message', '<a href=/messages/1/delete>Delete Message</a>'],
	])('does not let navigation metadata override %s risk', (expected, target) => {
		expect(classifyDiscordAction({ action: 'click_element', target, adapterIntent: 'navigate' }))
			.toBe(expected)
	})
})
