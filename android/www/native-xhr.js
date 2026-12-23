// native-xhr.js (Android): how a worker reaches Backend.java. window.RiverNative
// exists only in pages, so a worker makes synchronous requests that the app
// answers itself. The page passes the access key (see THE KEY in
// MainActivity.java) and this worker's name as the Worker's own name.
function riverNativeXhr() {
  'use strict';
  const me = JSON.parse(self.name);
  function ask(what, args) {
    let url = what + '?k=' + encodeURIComponent(me.key) + '&w=' + encodeURIComponent(me.owner);
    for (const k in args) url += '&' + k + '=' + encodeURIComponent(args[k]);
    const xhr = new XMLHttpRequest();
    xhr.open('GET', url, false);
    xhr.send();
    if (xhr.status !== 200) throw new Error('River’s data is unavailable (' + xhr.status + ')');
    return xhr.responseText;
  }
  return {
    query: (h, m, s, p) => ask('/__db', { h, m, s, p }),
    fs: (op, path, arg) => ask('/__fs', { op, path, arg }),
  };
}
