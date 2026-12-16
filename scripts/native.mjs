// node scripts/native.mjs path/to/program.js
// Only the model is scripted. Supply trusted, offline Code Mode programs:
// OpenCode's JS runtime itself has fetch, even with tool permissions denied.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { scratch } from '../src/scratch.ts';
import { join, resolve } from 'node:path';
import { formulas } from '../test/formulas.ts';
import { challenges } from '../test/challenges.ts';

const plugin = resolve(import.meta.dirname, '..');
const model = 'leansmoke/scripted';

// Match each main request to its own single-use program. A title/summary
// request, follow-up after execute, or concurrent session cannot consume it.
function reply(body, programs) {
  const functions = (body.tools ?? []).map(tool => tool.function).filter(Boolean);
  const execute = functions.find(tool => tool.name === 'execute');
  const last = body.messages.findLast(m => m.role === 'user');
  const tag = JSON.stringify(last?.content ?? '').match(/LeanRun-[a-f0-9]+/)?.[0];
  const program = programs.get(tag);
  if (!execute || !program) return { content: 'End of local smoke turn.' };
  const schema = execute.parameters;
  const [field] = schema.required ?? Object.keys(schema.properties);
  if (!field || schema.required?.length > 1 || schema.properties[field]?.type !== 'string') {
    throw new Error(`Unsupported execute input: ${JSON.stringify(schema)}`);
  }
  programs.delete(tag);
  return { tool_calls: [{
    id: `call_${randomUUID().replaceAll('-', '')}`, type: 'function',
    function: { name: 'execute', arguments: JSON.stringify({ [field]: program }) },
  }] };
}

function scriptedProvider(key, programs) {
  return createServer(async (req, res) => {
  if (req.method !== 'POST' || req.url !== '/v1/chat/completions' ||
      req.headers.authorization !== `Bearer ${key}`) {
    res.writeHead(403).end();
    return;
  }
  try {
    req.setEncoding('utf8');
    let data = '';
    for await (const chunk of req) data += chunk;
    const body = JSON.parse(data);
    const message = { role: 'assistant', ...reply(body, programs) };
    const finish_reason = message.tool_calls ? 'tool_calls' : 'stop';
    const base = { id: `chatcmpl-${randomUUID()}`, model: body.model, created: Math.floor(Date.now() / 1000) };
    if (!body.stream) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ...base, object: 'chat.completion', choices: [{ index: 0, message, finish_reason }] }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (delta, finish_reason = null) => {
      const choices = [{ index: 0, delta, finish_reason }];
      res.write(`data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', choices })}\n\n`);
    };
    if (message.tool_calls) message.tool_calls[0].index = 0;
    send(message);
    send({}, finish_reason);
    res.end('data: [DONE]\n\n');
  } catch (error) {
    console.error('Local provider:', error.message);
    res.writeHead(400).end();
  }
  });
}

export const permissions = [
  { action: '*', resource: '*', effect: 'deny' },
  { action: 'execute', resource: '*', effect: 'allow' },
  { action: 'lean_*', resource: '*', effect: 'allow' },
];

export async function fixture(extraChallenges = {}) {
const programs = new Map();
const key = `local-placeholder-${randomUUID()}`;
const provider = scriptedProvider(key, programs);
// Also act as a rejecting proxy for incidental non-loopback client traffic.
provider.on('connect', (_req, socket) => socket.destroy());

const root = await mkdtemp(resolve(scratch(), 'lean-native-'));
const cwd = join(root, 'project');
const env = {
  PATH: process.env.PATH, HOME: join(root, 'home'), USERPROFILE: join(root, 'home'),
  XDG_CONFIG_HOME: join(root, 'config'), XDG_CACHE_HOME: join(root, 'cache'),
  XDG_DATA_HOME: join(root, 'data'), XDG_STATE_HOME: join(root, 'state'),
  XDG_RUNTIME_DIR: join(root, 'runtime'), TMPDIR: join(root, 'tmp'), TMP: join(root, 'tmp'), TEMP: join(root, 'tmp'),
  OPENCODE_DISABLE_FREE_MODELS: '1', OPENCODE_DISABLE_MODELS_FETCH: '1',
  LEANSMOKE_API_KEY: key,
};
async function close() {
  provider.close();
  provider.closeAllConnections();
  await rm(root, { recursive: true, force: true });
}

try {
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  const origin = `http://127.0.0.1:${provider.address().port}`;
  env.HTTP_PROXY = env.HTTPS_PROXY = env.http_proxy = env.https_proxy = origin;
  env.NO_PROXY = env.no_proxy = 'localhost,127.0.0.1,::1';
  const config = join(env.XDG_CONFIG_HOME, 'opencode');
  for (const dir of [cwd, env.HOME, env.TMPDIR, env.XDG_RUNTIME_DIR, config]) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
  }
  // Update checks are only configurable at the user level, here under mkdtemp.
  await writeFile(join(config, 'opencode.jsonc'), JSON.stringify({ update: 'disable' }));
  await writeFile(join(cwd, 'opencode.jsonc'), JSON.stringify({
    model, plugins: [{package: plugin, options: {challenges:{...challenges,...extraChallenges}}}], snapshots: false, permissions,
    policies: [
      { action: 'provider.use', resource: '*', effect: 'deny' },
      { action: 'provider.use', resource: 'leansmoke', effect: 'allow' },
      { action: 'mcp.use', resource: '*', effect: 'deny' },
    ],
    providers: {
      leansmoke: {
        name: 'Local scripted smoke', env: ['LEANSMOKE_API_KEY'],
        package: '@opencode/ai/providers/openai-compatible',
        settings: { baseURL: `${origin}/v1`, encoding: 'none' },
        models: { scripted: { capabilities: { tools: true }, limit: { context: 128000, output: 32000 } } },
      },
    },
  }));
  return {cwd, env, close, prompt(program) {
    const tag = `LeanRun-${randomUUID().replaceAll('-', '')}`;
    programs.set(tag, program);
    return `Execute the supplied Lean smoke program once. ${tag}`;
  }};
} catch (e) {
  await close();
  throw e;
}
}

async function standalone() {
  if (process.argv.length !== 3) throw new Error('Usage: node scripts/native.mjs path/to/program.js');
  const program = (await readFile(process.argv[2], 'utf8')).replace('/*RADAR_FIXTURES*/', () =>
    `const formulas = ${JSON.stringify(formulas)}`);
  const {env, cwd, prompt, close} = await fixture();
  let child;
  let interrupted;
  function killGroup() {
    if (!child?.pid) return;
    try { process.kill(-child.pid, 'SIGKILL'); }
    catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
  function interrupt(signal) { interrupted = signal; killGroup(); }
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, interrupt);
  async function cli(...args) {
    if (interrupted) throw new Error(`Interrupted: ${interrupted}`);
    child = spawn('opencode', [args[0], '--standalone', ...args.slice(1)], {
      cwd, env, detached: true, stdio: ['ignore', 'pipe', 'inherit'],
    });
    let output = '';
    child.stdout.setEncoding('utf8').on('data', text => { output += text; });
    try {
      const [code, signal] = await once(child, 'close');
      if (code !== 0 || interrupted) {
        throw new Error(`opencode ${args[0]}: ${interrupted ?? signal ?? `exit ${code}`}\n${output.slice(-4000)}`);
      }
      return output;
    } finally {
      killGroup();
      child = undefined;
    }
  }
  const api = async (...args) => JSON.parse(await cli('api', ...args)).data;
  try {

  const session = await api('post', '/api/session', '--data', JSON.stringify({
    title: 'Native Lean Code Mode smoke', location: { directory: cwd }, permissions,
  }));
  if (!session?.id) throw new Error('OpenCode did not create the disposable session');
  const run = await cli('run', '--session', session.id, '--model', model, '--format', 'json',
    prompt(program));
  // Read the native tool state, not the scripted model's final text.
  const messages = await api('get', `/api/session/${session.id}/context`);
  const assistants = messages.filter(message => message.type === 'assistant');
  const calls = assistants.flatMap(message => message.content)
    .filter(part => part.type === 'tool' && part.name === 'execute');
  if (calls.length !== 1) {
    throw new Error(`Expected one execute call; recorded=${calls.length}\n${run.slice(-4000)}`);
  }
  const { state } = calls[0];
  for (const part of state.content ?? []) console.log(part.type === 'text' ? part.text : JSON.stringify(part));
  if (state.status !== 'completed' || state.metadata?.error) {
    throw new Error(`execute ${state.status}: ${JSON.stringify(state.error)}`);
  }
  const failure = assistants.find(message => message.error);
  if (failure) throw new Error(`OpenCode: ${JSON.stringify(failure.error)}`);
  } finally {
    await close();
  }
}

if (import.meta.main) await standalone();
