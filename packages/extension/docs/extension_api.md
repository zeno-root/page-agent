# Indofun AIGC Assistant Extension API

Integrate the Indofun AIGC Assistant extension into approved AIGC web apps and trigger multi-page browser tasks from page JavaScript. Protocol v2 is the supported platform contract in extension `1.8.1`.

## Trusted platform origins

External handshake and bridge injection are accepted only from these exact origins:

- `http://localhost:4800`
- `http://127.0.0.1:4800`
- `https://dev.indofun.ai`
- `https://beta.indofun.ai`
- `https://indofun.ai`
- `https://www.indofun.ai`

Subdomains, alternate ports, other schemes, iframes, and lookalike domains are not trusted. Chrome validates the top-level sender URL and tab origin; authority claimed inside the message body is ignored.

## Protocol v2 handshake and session

The platform page must initiate the handshake through Chrome external messaging. This is intentionally different from opening an extension page: it exercises the `externally_connectable` trust boundary.

```typescript
const clientInstanceId = crypto.randomUUID()

const hello = await new Promise<{
    ok: true
    extensionVersion: '1.8.1'
    protocolVersion: 2
    bridgeSessionId: string
    capabilities: readonly ['execute', 'stop', 'taskStatus', 'appearance']
}>((resolve, reject) => {
    chrome.runtime.sendMessage(
        PAGE_AGENT_EXTENSION_ID,
        {
            type: 'PAGE_AGENT_PLATFORM_HELLO',
            protocolVersion: 2,
            clientInstanceId,
        },
        (response) => {
            if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message))
            else resolve(response)
        }
    )
})

if (!hello?.ok || hello.protocolVersion !== 2) throw new Error('Page Agent v2 unavailable')

const bridge = window.PAGE_AGENT_EXT_V2
if (!bridge || bridge.protocolVersion !== 2) throw new Error('Page Agent v2 injection failed')

const session = bridge.bindSession({
    bridgeSessionId: hello.bridgeSessionId,
    clientInstanceId,
})
await session.ping()
```

The page owns `clientInstanceId` for its lifetime. The extension owns `bridgeSessionId`; bind only the ID returned by the latest successful hello. After an extension reload or heartbeat/context error, dispose the old session, send a new hello from the same still-loaded platform page, bind the new session, and confirm it with `ping()`.

### Execute, status, stop, and no replay

```typescript
const requestId = crypto.randomUUID()
const result = await session.execute({
    requestId,
    clientInstanceId,
    task: 'Read the current page and summarize the visible status.',
    config: {
        baseURL: 'http://localhost:4800/api/page-agent/llm-proxy',
        model: 'server-configured',
        onStatusChange: (status) => console.log(status),
    },
})

const status = await session.taskStatus(requestId)
await session.stop(requestId)
```

`session.execute()` resolves with the normal `ExecutionResult` when that operation owns and finishes the task. If the same `requestId` already has an active Background lease, it instead resolves the current operation with this explicit result:

```typescript
interface RunningDuplicateExecutionResult {
    state: 'running'
    duplicate: true
    reconciled: true
}
```

`RunningDuplicateExecutionResult` does not mean the logical task completed. It only closes the duplicate session operation so it cannot wait for a heartbeat that belongs to another Content controller. Keep the same `requestId`, call `taskStatus(requestId)` until it reaches a terminal state, and never call `execute` again automatically. The UI must remain running/reconciling and must not render this result as completed.

Each logical task gets one stable `requestId`. Receiving ACK means the extension accepted that execution. Never call `execute` again automatically after ACK, timeout, extension reload, navigation, or an ambiguous connection failure. Recover the session and call `taskStatus(requestId)` instead. A recovered status can be `running`, `completed`, `interrupted`, or `unknown`; `interrupted` and `unknown` require an explicit user decision before starting a new request with a new `requestId`.

Only one task lease can be active across side panel, Hub, legacy page API, and protocol v2. `PAGE_AGENT_BUSY`, `PAGE_AGENT_TASK_INTERRUPTED`, `PAGE_AGENT_EXTENSION_CONTEXT_INVALIDATED`, and `PAGE_AGENT_BRIDGE_HEARTBEAT_TIMEOUT` are stable recovery signals, not permission to replay.

### Release verification smoke

Run the packaged bridge smoke against a real approved AIGC page:

```bash
npm run smoke:aigc-bridge -- \
    --base-url=https://dev.indofun.ai/ \
    --extension-path=packages/extension/.output/chrome-mv3
```

The smoke accepts only the six exact origins listed above. For `localhost:4800` or `127.0.0.1:4800`, an actual AIGC platform page must already be running there with the normal Studio login and app shells; the smoke does not serve or accept a synthetic platform fixture.

The smoke loads the built unpacked extension in an isolated Chromium profile, uses a separate random-loopback-port deterministic LLM stub, keeps one read-only execution alive long enough to observe a real content heartbeat, then performs a full CDP uninstall/load of the same unpacked build. The still-loaded platform page must establish a new hello/session, ping successfully, preserve the original no-replay count, and return `unknown` for a fresh random `requestId` through the new background.

The report path defaults to `artifacts/aigc-platform-bridge-smoke.json`. Each run removes stale evidence before launch and writes a successful report atomically with a unique `runId` and `completedAt`. The report contains only version, protocol, capability, timing, lifecycle, error-count, package-hash, and artifact-path evidence; it excludes credentials, prompts, task text, and page content.

## Installation

### 1. Install the browser extension

Primary channel:

- Internal Indofun AIGC extension package generated by `npm run build:ext`.

### 2. Install type definitions (recommended)

```bash
npm install @page-agent/core --save-dev
```

### 3. Legacy authorization token

The token allows old page JS to call the legacy API (`window.PAGE_AGENT_EXT`). Protocol v2 uses the external handshake and session contract above instead.

Why token-based access is required:

- The extension has broad browser permissions (page access, navigation, multi-tab control).
- If abused, it can harm user privacy and security.
- Users must explicitly provide the token only to applications they trust.

Setup:

1. Open the extension side panel and copy your auth token.
2. Set the token in your page:

```typescript
localStorage.setItem('PageAgentExtUserAuthToken', 'your-token')
```

## Legacy v1 compatibility (one release)

`window.PAGE_AGENT_EXT`, `window.PAGE_AGENT_EXT_VERSION`, and `OPEN_HUB` remain available for the `1.8.1` transition release only. New platform code must use protocol v2. Compatibility does not weaken origin checks, task lease enforcement, or the v2 no-replay rule.

### Legacy quick start

```typescript
import type { AgentActivity, AgentStatus, ExecutionResult, HistoricalEvent } from '@page-agent/core'

// Wait for extension injection (up to 1 second)
async function waitForExtension(timeout = 1000): Promise<boolean> {
    const start = Date.now()
    while (Date.now() - start < timeout) {
        if (window.PAGE_AGENT_EXT) return true
        await new Promise((r) => setTimeout(r, 100))
    }
    return false
}

// Usage
if (await waitForExtension()) {
    const result = await window.PAGE_AGENT_EXT!.execute('Click the login button', {
        baseURL: 'http://localhost:4800/api/page-agent/llm-proxy',
        apiKey: 'your-v18-login-token',
        model: 'server-configured',
        onStatusChange: (status) => console.log('Status:', status),
        onActivity: (activity) => console.log('Activity:', activity),
    })
    console.log('Result:', result)
}
```

## Legacy global API

After token match, the extension injects APIs into `window`.

### `window.PAGE_AGENT_EXT_VERSION`

Extension version string (for capability checks before using the main API).

### `window.PAGE_AGENT_EXT`

Main namespace object.

#### `PAGE_AGENT_EXT.execute(task, config)`

Execute one agent task.

Parameters:

| Name     | Type            | Required | Description                          |
| -------- | --------------- | -------- | ------------------------------------ |
| `task`   | `string`        | Yes      | Task description                     |
| `config` | `ExecuteConfig` | Yes      | LLM settings, options, and callbacks |

Returns: `Promise<ExecutionResult>`

#### `PAGE_AGENT_EXT.stop()`

Stop the current task.

## Types

Install `@page-agent/core` for complete types:

```typescript
import type { AgentActivity, AgentStatus, ExecutionResult, HistoricalEvent } from '@page-agent/core'

export interface ExecuteConfig {
    baseURL: string
    model: string
    apiKey?: string

    // Global system-level instructions for the agent.
    // Equivalent to AgentConfig.instructions.system.
    systemInstruction?: string

    // Include the initial tab where page JS starts. Default: true.
    includeInitialTab?: boolean

    // Control all unpinned tabs in the window instead of only the tab group.
    // When enabled, agent sees and can switch to every non-pinned tab.
    // Default: false. Experimental.
    experimentalIncludeAllTabs?: boolean

    onStatusChange?: (status: AgentStatus) => void
    onActivity?: (activity: AgentActivity) => void
    onHistoryUpdate?: (history: HistoricalEvent[]) => void
}

export type Execute = (task: string, config: ExecuteConfig) => Promise<ExecutionResult>
```

`AgentStatus`

```typescript
type AgentStatus = 'idle' | 'running' | 'completed' | 'error' | 'stopped'
```

`AgentActivity`

```typescript
type AgentActivity =
    | { type: 'thinking' }
    | { type: 'executing'; tool: string; input: unknown }
    | { type: 'executed'; tool: string; input: unknown; output: string; duration: number }
    | { type: 'retrying'; attempt: number; maxAttempts: number }
    | { type: 'error'; message: string }
```

`HistoricalEvent`

```typescript
type HistoricalEvent =
    | { type: 'step'; stepIndex: number; reflection: AgentReflection; action: Action }
    | { type: 'observation'; content: string }
    | { type: 'user_takeover' }
    | { type: 'retry'; message: string; attempt: number; maxAttempts: number }
    | { type: 'error'; message: string; rawResponse?: unknown }
```

`ExecutionResult`

```typescript
interface ExecutionResult {
    success: boolean
    data: string
    history: HistoricalEvent[]
}
```

## Usage Examples

### Basic Execution

```typescript
const result = await window.PAGE_AGENT_EXT!.execute(
    'Fill in the email field with test@example.com and click Submit',
    {
        baseURL: 'https://api.openai.com/v1',
        apiKey: process.env.OPENAI_API_KEY!,
        model: 'gpt-5.2',
        includeInitialTab: false, // Optional: exclude current tab
        onStatusChange: (status) => console.log(status),
        onActivity: (activity) => console.log(activity),
    }
)
```

### Stop the Current Task

```typescript
window.PAGE_AGENT_EXT!.stop()
```

## Window Type Declaration

If you are not importing `@page-agent/core`, add:

```typescript
import type { AgentActivity, AgentStatus, ExecutionResult, HistoricalEvent } from '@page-agent/core'

interface ExecuteConfig {
    baseURL: string
    model: string
    apiKey?: string

    systemInstruction?: string

    includeInitialTab?: boolean
    experimentalIncludeAllTabs?: boolean
    onStatusChange?: (status: AgentStatus) => void
    onActivity?: (activity: AgentActivity) => void
    onHistoryUpdate?: (history: HistoricalEvent[]) => void
}

declare global {
    interface Window {
        PAGE_AGENT_EXT_VERSION?: string
        PAGE_AGENT_EXT?: {
            version: string
            execute: Execute
            stop: () => void
        }
    }
}
```
