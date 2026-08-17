import assert from 'node:assert/strict'
import test from 'node:test'

import { extensionIdFromManifest, parseBridgeSmokeOptions } from './smoke-aigc-platform-bridge.mjs'

test('requires an approved loopback origin and resolves the extension path', () => {
	assert.deepEqual(
		parseBridgeSmokeOptions([
			'--base-url=http://127.0.0.1:4800/page-agent',
			'--extension-path=extension-build',
			'--report-path=bridge-report.json',
		], '/tmp/work'),
		{
			baseUrl: 'http://127.0.0.1:4800/page-agent',
			extensionPath: '/tmp/work/extension-build',
			reportPath: '/tmp/work/bridge-report.json',
		}
	)
	assert.throws(
		() => parseBridgeSmokeOptions([
			'--base-url=https://attacker.example/', '--report-path=report.json',
		]),
		/approved loopback/
	)
	assert.throws(() => parseBridgeSmokeOptions([]), /requires --report-path/)
})

test('derives a stable Chrome extension id from the manifest key', () => {
	const key = Buffer.from('deterministic-test-key').toString('base64')
	assert.match(extensionIdFromManifest({ key }), /^[a-p]{32}$/)
	assert.equal(extensionIdFromManifest({ key }), extensionIdFromManifest({ key }))
})
