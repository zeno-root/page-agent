export type DiscordActionType =
	| 'safe'
	| 'send_message'
	| 'edit_message'
	| 'delete_message'
	| 'upload_file'
	| 'submit_form'
	| 'accept_invite'
	| 'join_leave_server'
	| 'settings_change'
	| 'member_role_permission'
	| 'webhook_change'
	| 'adapter_irreversible'
	| 'other_mutation'

export interface DiscordActionDescriptor {
	action: string
	target?: string
	content?: string
	key?: string
	adapterIntent?: string
	adapterRisk?: string
}

const SAFE_ACTIONS = new Set([
	'get_last_update_time',
	'get_browser_state',
	'update_tree',
	'clean_up_highlights',
	'hover_element',
	'scroll',
	'scroll_horizontally',
	'extract_page_text',
	'extract_structured_table',
])

const SAFE_CLICK_INTENTS = new Set(['read', 'navigate', 'scroll', 'expand'])
const SAFE_NAVIGATION_KEYS = new Set([
	'arrowup', 'arrowdown', 'arrowleft', 'arrowright', 'pageup', 'pagedown', 'home', 'end',
	'escape', 'tab', 'shift+tab',
])

/** Deterministic and deliberately conservative classification for Discord DOM actions. */
export function classifyDiscordAction(input: DiscordActionDescriptor): DiscordActionType {
	const action = normalized(input.action)
	const target = normalized(input.target)
	const combined = `${action} ${target}`

	if (SAFE_ACTIONS.has(action)) return 'safe'
	if (action === 'send_discord_direct_message') return 'send_message'
	if (action === 'press_key' && SAFE_NAVIGATION_KEYS.has(normalized(input.key))) return 'safe'
	if (input.adapterRisk === 'irreversible' || input.adapterIntent === 'irreversible') {
		return 'adapter_irreversible'
	}
	if (action === 'upload_file' || matches(combined, /\b(upload|attach(?:ment)?|file picker)\b/)) {
		return 'upload_file'
	}
	if (matches(combined, /\b(delete|remove|purge)\b.*\b(message|reply)\b|\b(message|reply)\b.*\b(delete|remove|purge)\b/)) {
		return 'delete_message'
	}
	if (matches(combined, /\b(edit|modify)\b.*\b(message|reply)\b|\b(message|reply)\b.*\b(edit|modify)\b/)) {
		return 'edit_message'
	}
	if (matches(combined, /\b(webhook|integration)\b/)) return 'webhook_change'
	if (matches(combined, /\b(members?|roles?|permissions?|moderators?|ban|kick|timeout)\b/)) {
		return 'member_role_permission'
	}
	if (matches(combined, /\b(setting|preference|notification|account|server|channel)\b/) &&
		(action === 'select_option' || matches(combined, /\b(save|change|update|enable|disable|toggle)\b/))) {
		return 'settings_change'
	}
	if (matches(combined, /\b(accept|join)\b.*\binvite\b|\binvite\b.*\b(accept|join)\b/)) {
		return 'accept_invite'
	}
	if (matches(combined, /\b(join|leave)\b.*\b(server|guild)\b|\b(server|guild)\b.*\b(join|leave)\b/)) {
		return 'join_leave_server'
	}
	if (matches(combined, /\b(submit|confirm|save|apply|continue|authorize)\b/) || action === 'submit') {
		return 'submit_form'
	}
	if (
		matches(combined, /\b(send|reply|message composer|message #|message @)\b/) ||
		(action === 'press_key' && normalized(input.key) === 'enter' && target.includes('message'))
	) {
		return 'send_message'
	}
	if (action === 'click_element' && input.adapterIntent && SAFE_CLICK_INTENTS.has(input.adapterIntent)) {
		return 'safe'
	}

	// input/select/click/keyboard/script and every unknown action may write state.
	return 'other_mutation'
}

function normalized(value: unknown): string {
	return typeof value === 'string' ? value.trim().toLowerCase() : ''
}

function matches(value: string, pattern: RegExp): boolean {
	return pattern.test(value)
}
