// db-shim.js (Android): the small part of better-sqlite3's interface that
// db-queries.js uses, prepare(sql).all(...) and .get(...), over a function
// run(handle, mode, sql, paramsJson) that returns {"rows":[...]} or
// {"error":"..."} as text. Handle 0 is the Bible; mode 1 stops after one row.
function riverDbShim(run) {
  function rows(sql, params, mode) {
    const r = JSON.parse(run(0, mode || 2, sql, JSON.stringify(params)));
    if (r.error) throw new Error(r.error);
    return r.rows;
  }
  // One screen of cross-references is some 200 single-row lookups, half of them
  // repeats, and each one crosses from the page into the app and back. The
  // database can't change while the app runs, so .get() answers are kept.
  const kept = new Map(), KEEP = 5000;
  function getOne(sql, params) {
    const key = sql + '\u0000' + JSON.stringify(params);
    let row = kept.get(key);
    if (row === undefined) {
      row = rows(sql, params, 1)[0] || null;
      if (kept.size >= KEEP) kept.delete(kept.keys().next().value);
      kept.set(key, row);
    }
    return row ? Object.assign({}, row) : undefined;
  }
  return {
    prepare: function (sql) {
      return {
        all: function (...params) { return rows(sql, params); },
        get: function (...params) { return getOne(sql, params); }
      };
    }
  };
}
