// db-worker.js (Android): runs the shared db-queries.js off the page's thread,
// so a long search never freezes scrolling. SQL goes to the native database as
// synchronous requests answered inside the app (native-xhr.js), which is what lets
// db-queries.js run here unchanged.
'use strict';
self.module = { exports: {} };
importScripts('db-queries.js', 'db-shim.js', 'native-xhr.js');

let queries;
try {
  queries = module.exports.createQueries(riverDbShim(riverNativeXhr().query));
  postMessage({ ready: true });
} catch (err) {
  postMessage({ ready: false, error: String(err && err.message || err) });
}

onmessage = function (e) {
  const { id, name, args } = e.data;
  try {
    if (!Object.prototype.hasOwnProperty.call(queries, name)) throw new Error('Not available in the Android app: ' + name);
    postMessage({ id, value: queries[name](...args) });
  } catch (err) {
    postMessage({ id, error: String(err && err.message || err) });
  }
};
