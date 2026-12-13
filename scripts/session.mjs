// Private V2 server for integration tests. Never use service discovery or a
// developer's home, credentials, sessions, providers or saved approvals.
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {setTimeout as delay} from 'node:timers/promises'
import {OpenCode} from '@opencode/client'
import {local} from '../src/environment.ts'
import {fixture, permissions} from './native.mjs'
import {watchTree} from './metrics.mjs'

// Harness watchdog only: wait for an observable transition, not a guessed
// elaboration duration. No proof or latency result is accepted by timeout.
export async function until(observe, label, ms = 30000) {
  const deadline = performance.now() + ms
  do {
    const value = await observe()
    if (value) return value
    await delay(40)
  } while (performance.now() < deadline)
  throw Error(`No transition: ${label}`)
}

function connect(child, exit) {
  return new Promise((resolve, reject) => {
    let banner = ''
    function data(chunk) {
      banner += chunk
      const baseUrl = banner.match(/http:\/\/127\.0\.0\.1:\d+(?=\s)/)?.[0]
      const auth = banner.match(/server password (\S+)(?=\s)/)?.[1]
      if (!baseUrl || !auth) return
      child.stderr.off('data', data)
      child.stdout.off('data', data)
      child.stdout.resume()
      child.stderr.resume()
      banner = ''
      // Only the ephemeral password from this process's own CLI banner.
      const authorization = 'Basic ' + Buffer.from('opencode:' + auth).toString('base64')
      resolve(OpenCode.make({baseUrl, headers:{authorization}}))
    }
    child.stdout.on('data', data)
    child.stderr.on('data', data)
    exit.then(() => reject(Error('Private V2 server stopped')), reject)
  })
}

export async function withServer(run, challenges = {}) {
  const f = await fixture(challenges)
  const child = spawn('opencode', ['serve','--hostname','127.0.0.1','--port','0'], {
    env:f.env, cwd:f.cwd, detached:true, stdio:['ignore','pipe','pipe']
  })
  const exit = once(child, 'close')
  const shutdown = () => { if (child.exitCode === null && !child.signalCode) child.kill('SIGTERM') }
  const signals = ['SIGTERM','SIGHUP','SIGINT']
  for (const s of signals) process.on(s, shutdown)
  const watchdog = setTimeout(shutdown, 600000).unref()
  let tree
  try {
    const client = await connect(child, exit)
    assert.equal((await client.server.info()).version, '2.5.1')
    const create = async (rules = permissions, directory = f.cwd) => {
      const {id} = await client.session.create({
        location:{directory}, permissions:rules, title:'Lean integration',
        model:{providerID:'leansmoke',id:'scripted'}
      })
      return {sessionID:id}
    }
    const calls = async s => (await client.session.context(s))
      .filter(m=>m.type==='assistant').flatMap(m=>m.content)
      .filter(p=>p.type==='tool' && p.name==='execute')
    async function start(s, program) {
      const count = (await calls(s)).length
      await client.session.prompt({...s,text:f.prompt(program)})
      return async () => {
        await client.experimental.session.wait(s)
        const items = await calls(s)
        assert.equal(items.length,count+1,'Expected exactly one new native execute call')
        return items.at(-1).state
      }
    }
    const execute = async (s, program) => result(await (await start(s,program))())
    tree = watchTree(child.pid,local)
    return await run({client, create, start, execute, tree, cwd:f.cwd})
  } finally {
    clearTimeout(watchdog)
    for (const s of signals) process.off(s, shutdown)
    shutdown()
    const force = setTimeout(()=>child.kill('SIGKILL'), 5000).unref()
    try { await exit } finally {
      clearTimeout(force)
      try {
        // An orphaned exit record can briefly be awaiting PID 1's waitpid.
        // Require actual disappearance, including the previously seen PIDs.
        if (tree) await until(()=>{
          const end = tree.sample()
          return !end.zombies && !end.pids.length
        }, 'all descendants reaped after server exit',5000)
      } finally {
        tree?.stop()
        await f.close()
      }
    }
  }
}

export function result(state) {
  assert.equal(state.status,'completed',JSON.stringify(state.error))
  const text = state.content.find(p=>p.type==='text').text
  if (state.metadata?.error) throw Error(text)
  return JSON.parse(text)
}

export function clean(tree) {
  return until(()=>{
    const m = tree.sample()
    return !(m.lean || m.bwrap || m.guard || m.audit || m.export || m.leanchecker ||
      m.lean4lean || m.temps || m.zombies) && m
  },'all owned Lean processes and scratch reaped').catch(e=>{
    const {pids,temps,zombies,readErrors} = tree.sample()
    throw Error(`${e.message}: ${JSON.stringify({pids,temps,zombies,readErrors})}`)
  })
}
