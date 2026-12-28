// ROS-45 labelled wiring check (NOT a native-sheet proof). Main-process confirm dialog is stubbed over the inspector (9229);
// the renderer is driven over CDP (9333) through window.roster. Lives outside the repo.
import { writeFileSync } from 'node:fs'
const OUT = '/tmp/ros45-evidence/wiring'
const results = []
const record = (step, expected, observed, pass) => { results.push({ step, expected, observed, pass }); console.log(`${pass ? 'PASS' : 'FAIL'} | ${step} | expected: ${expected} | observed: ${observed}`) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function connect(url) {
  const ws = new WebSocket(url)
  let id = 0; const pending = new Map()
  ws.onmessage = (m) => { const msg = JSON.parse(m.data); if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id) } }
  return new Promise((r) => { ws.onopen = () => r({
    send: (method, params = {}) => new Promise((res) => { const mid = ++id; pending.set(mid, res); ws.send(JSON.stringify({ id: mid, method, params })) }),
    close: () => ws.close(),
  }) })
}

const pageTarget = (await (await fetch('http://localhost:9333/json/list')).json()).find((t) => t.type === 'page')
const renderer = await connect(pageTarget.webSocketDebuggerUrl)
const nodeTarget = (await (await fetch('http://127.0.0.1:9229/json/list')).json())[0]
const main = await connect(nodeTarget.webSocketDebuggerUrl)
await main.send('Runtime.enable')

const mainEval = async (expression) => {
  const r = await main.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
  if (r.result.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description ?? 'main eval error')
  return r.result.result.value
}
const rEval = async (expression) => {
  const r = await renderer.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
  if (r.result.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description ?? 'renderer eval error')
  return r.result.result.value
}
await renderer.send('Runtime.enable')
await sleep(1500)

// Stub: record every confirm the main process asks, and answer from a queue. Original kept for restore.
const stubbed = await mainEval(`(() => {
  const { dialog } = process.mainModule.require('electron')
  globalThis.__e2eDialog = globalThis.__e2eDialog || { calls: [], answers: [] }
  if (!dialog.__e2eStubbed) {
    dialog.__e2eStubbed = true
    dialog.showMessageBox = async (...args) => {
      const opts = args.length === 2 ? args[1] : args[0]
      const answer = globalThis.__e2eDialog.answers.shift() ?? 0
      globalThis.__e2eDialog.calls.push({ type: opts.type, buttons: opts.buttons, defaultId: opts.defaultId, cancelId: opts.cancelId, message: opts.message, detail: opts.detail, answered: answer })
      return { response: answer, checkboxChecked: false }
    }
  }
  return true
})()`)
record('00 stub installed in main process (showMessageBox, labelled wiring check)', 'stub active', stubbed ? 'stub active' : 'not active', stubbed === true)

// Renderer broadcast listener.
await rEval(`(() => { window.__e2e = { sessions: [] }; window.roster.sessions.onEvent((e) => window.__e2e.sessions.push(e.type)); return true })()`)

const stamp = Date.now()
const agentId = await rEval(`(async () => (await window.roster.agents.create({ name: 'Wiring Agent ${stamp}', runner: 'pi', model: 'anthropic/claude-haiku-4-5', systemPrompt: 'Test.', skills: [], mcpServers: [] })).id)()`)
record('01 create agent', 'agent id returned', String(agentId), !!agentId)
const sessionId = await rEval(`window.roster.sessions.create('${agentId}', 'Wiring session ${stamp}', null).then(s => s.id)`)
record('02 create session', 'session id returned', String(sessionId), !!sessionId)
await rEval(`window.roster.sessions.archive('${sessionId}')`)
const archived = await rEval(`window.roster.sessions.listArchived().then(l => l.some(s => s.id === '${sessionId}'))`)
record('03 archive session (precondition for Delete)', 'session archived', `archived ${archived}`, archived === true)

// Delete -> Cancel
await mainEval(`globalThis.__e2eDialog.calls.length = 0; globalThis.__e2eDialog.answers.push(0); true`)
await rEval(`window.__e2e.sessions.length = 0`)
const cancelResult = await rEval(`window.roster.sessions.remove('${sessionId}')`)
const dialogCancel = await mainEval(`globalThis.__e2eDialog.calls.slice()`)
const stillArchived = await rEval(`window.roster.sessions.listArchived().then(l => l.some(s => s.id === '${sessionId}'))`)
const cancelEvents = await rEval(`window.__e2e.sessions.slice()`)
const d = dialogCancel[0] ?? {}
record('05a dialog asked on Delete: message text', 'Delete "Wiring session…"? with warning type', JSON.stringify({ message: d.message, type: d.type }), d.message === `Delete "Wiring session ${stamp}"?` && d.type === 'warning')
record('05b dialog button labels and cancel mapping', 'buttons [Cancel, Delete]; cancelId 0', JSON.stringify({ buttons: d.buttons, cancelId: d.cancelId, defaultId: d.defaultId }), JSON.stringify(d.buttons) === '["Cancel","Delete"]' && d.cancelId === 0)
record('05 delete -> Cancel (wiring): remove resolves false; session kept', 'false; still archived', `resolved ${cancelResult}; still archived ${stillArchived}; events ${JSON.stringify(cancelEvents)}`, cancelResult === false && stillArchived === true && cancelEvents.length === 0)

// Delete -> Delete
await mainEval(`globalThis.__e2eDialog.calls.length = 0; globalThis.__e2eDialog.answers.push(1); true`)
await rEval(`window.__e2e.sessions.length = 0`)
const deleteResult = await rEval(`window.roster.sessions.remove('${sessionId}')`)
const dialogDelete = await mainEval(`globalThis.__e2eDialog.calls.slice()`)
await sleep(800)
const gone = await rEval(`window.roster.sessions.listArchived().then(l => !l.some(s => s.id === '${sessionId}'))`)
const deleteEvents = await rEval(`window.__e2e.sessions.slice()`)
const d2 = dialogDelete[0] ?? {}
record('06 delete -> Delete (wiring): dialog answered Delete; remove resolves true; session gone', 'true; gone', `answered ${d2.answered}; resolved ${deleteResult}; gone ${gone}`, d2.answered === 1 && deleteResult === true && gone === true)
record('07 session-deleted broadcast reaches renderer (wiring)', 'session-deleted in renderer events', JSON.stringify(deleteEvents), deleteEvents.includes('session-deleted'))

writeFileSync(`${OUT}/results.json`, JSON.stringify({ dialogs: await mainEval(`globalThis.__e2eDialog.calls.slice()`), results }, null, 2))
console.log('DONE', results.filter((r) => r.pass).length, '/', results.length)
renderer.close(); main.close()
