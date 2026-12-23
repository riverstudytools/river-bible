// module-worker.js (Android): one add-on module's own thread, in place of the
// process it gets on the desktop. It runs the same module-process.js, and so
// the same QuickJS sandbox, over node-shims.js. android-client.js ends a stuck
// one by terminating it and closing its databases.
'use strict';
importScripts('node-shims.js', 'native-xhr.js', 'module-worker-lib.js');

self.Buffer = { isBuffer: () => false };      // blobs arrive as { $blob } already
self.process = {                              // how module-process.js talks to module-host.js
  versions: {},
  send: (m) => postMessage(m),
  on(event, fn) { if (event === 'message') self.onmessage = (e) => fn(e.data); },
};
riverNode(riverNativeXhr(), riverModuleFiles)('./module-process.js');
