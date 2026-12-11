// module-process.js — the process one River module runs in.
//
// module-host.js starts one of these per enabled module: with Electron's
// utilityProcess on the desktop, with child_process.fork on the website. The
// module's own code runs inside module-sandbox.js's QuickJS sandbox here; the
// separate process is what lets River stop a module that's stuck, even
// inside a SQLite query, by killing it, without touching River or any other
// module.
//
// Messages in:   { type: 'load', root, manifest }
//                { type: 'call', id, op, args }       (args: a JSON string)
// Messages out:  { type: 'loaded', ops } | { type: 'loadError', error }
//                { type: 'result', id, value } | { type: 'result', id, error, statusCode }

'use strict';

const Database = require('better-sqlite3');
const { openModule } = require('./module-sandbox');

// Electron's utilityProcess talks over process.parentPort; a forked Node
// process over process.send.
const port = process.parentPort
  ? { send: (m) => process.parentPort.postMessage(m), on: (fn) => process.parentPort.on('message', (e) => fn(e.data)) }
  : { send: (m) => process.send(m), on: (fn) => process.on('message', fn) };

// A forked process whose parent has gone away exits rather than lingering.
if (!process.parentPort) process.on('disconnect', () => process.exit(0));

let mod = null;

port.on(async (msg) => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'load') {
    try {
      mod = await openModule(msg.root, msg.manifest, { Database, log: console });
      port.send({ type: 'loaded', ops: mod.ops });
    } catch (err) {
      port.send({ type: 'loadError', error: err.message });
    }
    return;
  }
  if (msg.type === 'call') {
    try {
      if (!mod) throw Object.assign(new Error('module is not loaded'), { statusCode: 503 });
      port.send({ type: 'result', id: msg.id, value: mod.call(msg.op, msg.args) });
    } catch (err) {
      port.send({ type: 'result', id: msg.id, error: err.message, statusCode: err.statusCode || 500 });
    }
  }
});
