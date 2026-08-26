import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const wxtConfigSource = fs.readFileSync(path.resolve(__dirname, '../../wxt.config.js'), 'utf8')

describe('extension manifest permissions', () => {
	it('keeps the approved unrestricted permission set without unrelated sensitive permissions', () => {
		expect(wxtConfigSource).toContain("host_permissions: ['<all_urls>']")
		expect(wxtConfigSource).toContain(
			"permissions: ['tabs', 'tabGroups', 'sidePanel', 'storage', 'scripting']"
		)
		expect(wxtConfigSource).not.toContain("'cookies'")
		expect(wxtConfigSource).not.toContain("'history'")
		expect(wxtConfigSource).not.toContain("'downloads'")
	})

	it('allows external messages only from the exact approved AIGC platform origins', () => {
		for (const match of [
			'http://localhost:4800/*',
			'http://127.0.0.1:4800/*',
			'https://dev.indofun.ai/*',
			'https://beta.indofun.ai/*',
			'https://indofun.ai/*',
			'https://www.indofun.ai/*',
		]) {
			expect(wxtConfigSource).toContain(`'${match}'`)
		}
		expect(wxtConfigSource).not.toContain("externally_connectable: {\n\t\t\tmatches: ['http://localhost/*']")
		expect(wxtConfigSource).not.toContain('*://*.indofun.ai/*')
		expect(wxtConfigSource).not.toContain("externally_connectable: {\n\t\t\tmatches: ['<all_urls>']")
	})
})
