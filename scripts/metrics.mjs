import { closeSync, constants, lstatSync, openSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';

function leanRole(cmdline) {
  const args = cmdline.split('\0');
  for (let i = 1; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') break;
    if (arg === '--run') {
      const script = basename(args[i + 1] ?? '');
      if (script === 'Audit.lean') return 'audit';
      if (script === 'Export.lean') return 'export';
      break;
    }
    if (arg === '--worker' || arg.startsWith('--worker=')) return 'workers';
    if (arg === '--server' || arg.startsWith('--server=')) return 'servers';
  }
  return 'otherLean';
}

const helpers = new Map([
  ['guard', 'guard'],
  ['bwrap', 'bwrap'], ['leanchecker', 'leanchecker'], ['lean4lean', 'lean4lean'],
  ['Audit', 'audit'], ['Export', 'export'],
]);

function scratch(localPath, current, attempt) {
  const pending = [];
  for (const name of attempt(() => readdirSync(localPath)) ?? []) {
    if (/^(audit|library)-/.test(name)) pending.push(join(localPath, name));
  }
  current.temps = pending.length;
  while (pending.length) {
    const path = pending.pop();
    const stat = attempt(() => lstatSync(path));
    if (stat?.isFile()) current.tempBytes += stat.size;
    if (stat?.isDirectory()) {
      for (const name of attempt(() => readdirSync(path)) ?? []) pending.push(join(path, name));
    }
  }
  current.tempMiB = current.tempBytes / 2 ** 20;
}

export function watchTree(rootPid, localPath) {
  if (!Number.isSafeInteger(rootPid) || rootPid <= 0) throw new Error('Invalid server PID');
  const seen = new Set();
  const peak = {};
  let tracked = new Map([[rootPid, {}]]);
  let nextPss = 0;

  function collect(withPss) {
    const current = {
      rssMiB: 0, pssMiB: 0, pssMissing: 0, rootFds: 0, fds: 0,
      servers: 0, workers: 0, lean: 0, otherLean: 0, bwrap: 0, guard: 0,
      leanchecker: 0, lean4lean: 0, audit: 0, export: 0, zombies: 0,
      temps: 0, tempBytes: 0, tempMiB: 0, readErrors: 0,
    };
    const pids = [];
    function attempt(read) {
      try { return read(); } catch (error) {
        if (error.code !== 'ENOENT' && error.code !== 'ESRCH') current.readErrors++;
      }
    }

    // Map iteration visits newly discovered children in this same sample.
    // Require parentage on discovery, then follow starttime even after adoption.
    const next = new Map();
    for (const [pid, expected] of tracked) {
      const errors = current.readErrors;
      const fd = attempt(() => openSync(`/proc/${pid}`, constants.O_DIRECTORY));
      // Pin this proc directory for all reads, even if the PID is recycled.
      const base = `/proc/self/fd/${fd}`;
      const text = file => attempt(() => readFileSync(`${base}/${file}`, 'utf8')) ?? '';
      const list = dir => attempt(() => readdirSync(`${base}/${dir}`)) ?? [];
      try {
        const stat = fd === undefined ? '' : text('stat');
        if (!stat) {
          if (expected.start && current.readErrors > errors) next.set(pid, expected);
          continue;
        }
        const end = stat.lastIndexOf(')');
        const comm = stat.slice(stat.indexOf('(') + 1, end);
        const fields = stat.slice(end + 2).split(' '); // starts at field 3 (state)
        const start = fields[19];
        if (expected.start && expected.start !== start) continue;
        if (expected.parent && expected.parent !== Number(fields[1])) continue;
        next.set(pid, { start });
        if (pid !== rootPid) seen.add(`${pid}:${start}`);
        if (fields[0] === 'Z') { current.zombies++; continue; }
        if (fields[0] === 'X') continue;

        for (const tid of list('task')) {
          for (const child of text(`task/${tid}/children`).match(/\d+/g) ?? []) {
            const id = Number(child);
            if (!tracked.has(id)) tracked.set(id, { parent: pid });
          }
        }
        if (pid !== rootPid) {
          let role = helpers.get(comm);
          if (comm === 'lean') {
            current.lean++;
            role = leanRole(text('cmdline'));
          }
          if (role) current[role]++;
          pids.push({ pid, comm, role });
        }
        const fds = list('fd').length;
        if (pid === rootPid) current.rootFds = fds;
        current.fds += fds;
        current.rssMiB += Number(text('status').match(/^VmRSS:\s+(\d+)/m)?.[1] ?? 0) / 1024;
        if (withPss) {
          const pss = text('smaps_rollup').match(/^Pss:\s+(\d+)/m);
          if (pss) current.pssMiB += Number(pss[1]) / 1024;
          else current.pssMissing++;
        }
      } finally {
        if (fd !== undefined) closeSync(fd);
      }
    }
    tracked = next;
    scratch(localPath, current, attempt);
    for (const [key, value] of Object.entries(current)) peak[key] = Math.max(peak[key] ?? 0, value);
    if (withPss) nextPss = performance.now() + 1000;
    return { ...current, pids };
  }

  // Full PSS on explicit samples; avoid walking page tables on every tick.
  const sample = () => collect(true);
  const baseline = sample();
  const timer = setInterval(() => collect(performance.now() >= nextPss), 200).unref();
  function stop() {
    clearInterval(timer);
    return sample();
  }
  return { sample, stop, baseline, peak, get seen() { return seen.size; } };
}
