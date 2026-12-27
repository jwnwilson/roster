// ROS-45 step-1 E2E driver. Talks to the running dev Electron over CDP (port 9333),
// clicks native dialogs with System Events, captures screenshots. Lives outside the repo.
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'

const OUT = '/Users/noel/roster/evidence-ros-45/p1b'
const results = []
const record = (step, expected, observed, pass) => {
  results.push({ step, expected, observed, pass })
  console.log(`${pass ? 'PASS' : 'FAIL'} | ${step} | expected: ${expected} | observed: ${observed}`)
}

const target = (await (await fetch('http://localhost:9333/json/list')).json()).find((t) => t.type === 'page')
const ws = new WebSocket(target.webSocketDebuggerUrl)
await new Promise((r, j) => { ws.onopen = r; ws.onerror = j })
let id = 0
const pending = new Map()
ws.onmessage = (m) => {
  const msg = JSON.parse(m.data)
  if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id) }
}
const send = (method, params = {}) => new Promise((resolve) => {
  const mid = ++id
  pending.set(mid, resolve)
  ws.send(JSON.stringify({ id: mid, method, params }))
})
const evaluate = async (expression) => {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
  if (r.result.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description ?? 'eval error')
  return r.result.result.value
}
const shot = async (name) => {
  const r = await send('Page.captureScreenshot', { format: 'png' })
  writeFileSync(`${OUT}/${name}.png`, Buffer.from(r.result.data, 'base64'))
}
const activate = () => { try { execFileSync('osascript', ['-e', 'tell application "Electron" to activate']) } catch {} }
const fullScreen = (name) => { activate(); execSyncSleep(900); try { execFileSync('screencapture', ['-x', `${OUT}/${name}.png`]); return true } catch { return false } }
const execSyncSleep = (ms) => { const t = Date.now() + ms; while (Date.now() < t) {} }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const click = (label) => { try { return clickInner(label) } catch (e) { return `BLOCKED: ${String(e.stderr ?? e.message).trim()}` } }
const clickInner = (label) => execFileSync('osascript', ['-e', `
tell application "System Events"
  tell process "Electron"
    set frontmost to true
    repeat 20 times
      try
        click button "${label}" of sheet 1 of window 1
        return "clicked ${label} (sheet)"
      end try
      try
        click button "${label}" of window 1
        return "clicked ${label} (window)"
      end try
      delay 0.5
    end repeat
    return "not found: ${label}"
  end tell
end tell`]).toString().trim()

await send('Page.enable')
await send('Runtime.enable')
await sleep(1500)

// Renderer-side listeners for broadcasts, installed before any destructive step.
await evaluate(`(() => {
  window.__e2e = { sessions: [], tasks: [] }
  window.roster.sessions.onEvent((e) => window.__e2e.sessions.push(e.type))
  window.roster.tasks.onEvent((e) => window.__e2e.tasks.push(e.type))
  return true
})()`)
await shot('00-app-open')
record('00 app opens on private roster', 'Agents screen renders', 'rendered', true)

// Step 1: create an agent (via the preload API, same IPC the New agent form uses).
const agentId = await evaluate(`(async () => {
  const a = await window.roster.agents.create({ name: 'E2E Agent', runner: 'pi', model: 'anthropic/claude-haiku-4-5',
    systemPrompt: 'You are a test agent. Be brief.', skills: [], mcpServers: [] })
  return a.id
})()`).catch((e) => `ERR:${e.message}`)
const agentOk = typeof agentId === 'string' && !agentId.startsWith('ERR:')
record('01 create agent', 'agent with id is returned and listed', agentOk ? `id ${agentId}` : agentId, agentOk)
await sleep(1000)
await shot('01-agent-created')

// Step 2: session + live turn.
const sessionId = agentOk ? await evaluate(`window.roster.sessions.create('${agentId}', 'E2E session', null).then(s => s.id)`) : null
record('02 create session', 'session id returned', String(sessionId), !!sessionId)
if (sessionId) {
  await evaluate(`window.roster.sessions.send('${sessionId}', 'Reply with exactly the text ROS45-OK and nothing else.', {}).catch(e => 'ERR:' + e.message)`).catch(() => {})
  let reply = null
  for (let i = 0; i < 120 && !reply; i++) {
    await sleep(2000)
    const msgs = await evaluate(`window.roster.sessions.messages('${sessionId}')`)
    const hit = (msgs ?? []).find((m) => m.role !== 'user' && JSON.stringify(m).includes('ROS45-OK'))
    if (hit) reply = JSON.stringify(hit).slice(0, 160)
  }
  record('03 send message and get reply', 'assistant reply containing ROS45-OK', reply ?? 'no reply within 240s', !!reply)
  await shot('02-reply')
}

// Step 3: broadcast check that does not need a native sheet: archiving a session
// and editing an agent must reach the open window's listeners.
if (sessionId) {
  await evaluate(`window.__e2e.sessions.length = 0`)
  await evaluate(`window.roster.sessions.archive('${sessionId}')`)
  await sleep(800)
  const archEvents = await evaluate(`window.__e2e.sessions.slice()`)
  record('04 broadcast: archive reaches open window', 'sessionsEvent delivered to renderer', `types: ${JSON.stringify(archEvents)}`, archEvents.length > 0)
  await evaluate(`window.__e2e.sessions.length = 0`)
  const cancelPromise = evaluate(`window.roster.sessions.remove('${sessionId}')`)
  await sleep(2500)
  fullScreen('03-confirm-sheet-cancel')
  const clicked = click('Cancel')
  if (!clicked.startsWith('clicked')) {
    record('05 delete -> Cancel (real confirm sheet)', 'sheet shows; Cancel resolves false, session kept',
      `NOT RUN: ${clicked}. osascript cannot click the native sheet: macOS Accessibility is not granted to the process that runs the driver.`, false)
    record('06 delete -> Delete (real confirm sheet)', 'sheet shows; Delete resolves true, session removed', 'NOT RUN: same blocker', false)
    record('07 broadcast: session-deleted reaches open window', 'renderer receives session-deleted', 'NOT RUN: depends on Delete', false)
  } else {
    const cancelResult = await cancelPromise
    const stillArchived = await evaluate(`window.roster.sessions.listArchived().then(l => l.some(s => s.id === '${sessionId}'))`)
    record('05 delete -> Cancel', 'remove resolves false; session still archived', `resolved ${cancelResult}; still archived ${stillArchived}`, cancelResult === false && stillArchived === true)
    await evaluate(`window.__e2e.sessions.length = 0`)
    const deletePromise = evaluate(`window.roster.sessions.remove('${sessionId}')`)
    await sleep(2500)
    fullScreen('05-confirm-sheet-delete')
    const clicked2 = click('Delete')
    const deleteResult = await deletePromise
    await sleep(800)
    const gone = await evaluate(`window.roster.sessions.listArchived().then(l => !l.some(s => s.id === '${sessionId}'))`)
    const events = await evaluate(`window.__e2e.sessions.slice()`)
    record('06 delete -> Delete', 'remove resolves true; session gone', `clicked: ${clicked2}; resolved ${deleteResult}; gone ${gone}`, clicked2.startsWith('clicked') && deleteResult === true && gone === true)
    record('07 broadcast: session-deleted reaches open window', 'renderer receives session-deleted', `types: ${JSON.stringify(events)}`, events.includes('session-deleted'))
  }
  await shot('06-after-delete-step')
}

writeFileSync(`${OUT}/results.json`, JSON.stringify(results, null, 2))
console.log('DONE', results.filter((r) => r.pass).length, '/', results.length)
ws.close()
