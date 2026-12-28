/* global localStorage, sessionStorage, fetch, IntersectionObserver, CustomEvent, URLSearchParams */
/**
 * Solutions progress: local-first, synced for signed-in readers.
 *
 * Runs on every page (it owns window.docsSolutions, which the landing page
 * reads for "Continue where you left off" and which recommendation cards use for
 * analytics) but only wires page UI on solution overview and step pages
 * (<body class="solution|solution-step" data-solution-id=...>).
 *
 * Store (localStorage 'docs-solutions-progress'), v2:
 *   { v: 2, updatedAt, solutions: { <id>: {
 *       steps: { <stepId>: { done: true|false, at } }, currentStep,
 *       startedAt, updatedAt, completedAt, solutionVersion } },
 *     prefs: { platform: { value, at } } }
 * Timestamps are epoch milliseconds. Every step keeps its own state and the
 * time it was last set, so an un-mark ({ done: false, at }) is an edit like a
 * mark and survives a merge with a copy that still has the step done. v1
 * stores ({ completedSteps: [stepId] } per solution) are migrated on read.
 * getState() and getRecord() also hand out a derived `completedSteps` list
 * (done steps, oldest mark first) for readers such as 29-solutions-home.js;
 * it is never stored or sent.
 *
 * `prefs` is optional: the platform tab the reader last picked
 * (34-solution-platform.js owns it). Each entry carries its own `at`; the
 * later one wins, a tie goes to the incoming side, and an entry with an
 * invalid value is dropped, with the same checks as docs-site. An unknown key
 * or preference name is dropped on read. The store carries `prefs` only when
 * an entry exists. Signed out, the preferences stay in this browser; they
 * sync through the same merge once the reader signs in.
 *
 * Storage failures fail closed: the storage objects are reached through a
 * guarded accessor (a blocked-storage getter throws in some browsers), reads
 * give an empty store, writes are dropped, and the page keeps an in-memory copy
 * so the UI still works for the current view. Caps: 50 solutions x 100 step
 * entries, evicting the least recently updated first.
 *
 * Rules:
 *   - Nothing is ever marked complete implicitly. Only the explicit "Mark step
 *     complete" click does that. Loading a step only records it as current.
 *   - Completed count = done steps that are still step ids of the current
 *     version. Unknown ids are kept (they may return) but never counted.
 *   - completedAt is recomputed against the page's step list on every mark and
 *     on load: set when every current step is done, null otherwise.
 *   - A stored solutionVersion that differs from the page's version shows the
 *     version-changed notice once per tab session.
 *   - Every local write re-reads storage and merges before persisting, and a
 *     `storage` event from another tab merges and re-renders, so two tabs never
 *     overwrite each other. A page restored from the back-forward cache
 *     re-reads everything.
 *   - Signed in (rp_docs_auth hint cookie): GET /solutions/progress (60 s
 *     sessionStorage cache); first sign-in in this browser or dirty local state
 *     PUTs the merged store. A PUT answer is merged with the current local
 *     state, and the store stays dirty if it changed while the PUT was in
 *     flight. Hint false -> true merges; true -> false (sign-out, cookie
 *     expiry) clears local state only when everything was synced, otherwise
 *     it is kept as this device's progress.
 *   - Merge is mergeStores(existing, incoming), the same function as the
 *     server's mergeAll(existing, incoming). On load the client calls
 *     mergeStores(remote, local), the same roles the server uses for (stored,
 *     clientBody). Per step: the later `at` wins, a tie goes to done. Per
 *     solution: max updatedAt, min startedAt, currentStep and solutionVersion
 *     from the later record (incoming wins a tie; falling back to the other
 *     when null), completedAt = earliest, but null when the two versions
 *     differ or a step was un-marked after it. Ids are validated with the
 *     server's regexes and timestamps are clamped to now + 5 minutes.
 *     tests/solution-progress/fixtures/merge-vectors.json is the shared
 *     contract (a byte-identical copy of docs-site's
 *     tests/fixtures/solutions-progress-merge.json).
 *   - Download errors: docs-site sends a failed download navigation back to
 *     the page as ?download_error=<code>; the page says what happened and
 *     points at the steps, which show every file in full. Draft solutions have
 *     no release yet, so
 *     their download CTA reads "Download available at release" and does
 *     nothing.
 *   - Every code block the extension annotated with data-solution-file gets a
 *     download control in its toolbox (next to Copy), which serves that one
 *     file from the same endpoint as the bundle. It honours the solution's own
 *     data-solution-download policy exactly as the bundle CTA does, so a
 *     reader is never asked to sign in for one file while the whole zip is
 *     free, and never sees a control where the CTA itself is absent. The
 *     download starts on return from sign-in.
 *   - A step's Files for this step list links each file in the catalog
 *     record's `files` allowlist (data-solution-files on the body) as a
 *     data-sol-file-link entry. Each one goes through the very same handler
 *     as the code-block control: same URL builder, same sign-in gate and
 *     intent=download&path= round trip, inert for a draft. No file of a
 *     solution has a public download link.
 *   - Gates exist only on Save and on the authenticated download. Anonymous
 *     readers can start, mark steps, and see progress on this device.
 *   - Analytics: track(name, props) -> window.heap.track when present, and
 *     window.dataLayer.push always. No PII.
 */
;(function () {
  'use strict'

  var STORE_KEY = 'docs-solutions-progress'
  var HINT_KEY = 'docs-solutions-progress-hint'
  var DIRTY_KEY = 'docs-solutions-progress-dirty'
  var REMOTE_CACHE_KEY = 'docs-solutions-progress-remote'
  var PENDING_KEY = 'docs-solutions-pending-intent'
  var ACTIVITY_KEY = 'docs-solutions-activity-sent'
  var VERSION_NOTICE_KEY = 'docs-solutions-version-notice'
  var DEBUG_RECS_KEY = 'docs-debug-recs'
  var PROGRESS_ENDPOINT = '/solutions/progress'
  var DOWNLOAD_ENDPOINT = '/solutions/download'
  var DOWNLOAD_LINK_ENDPOINT = '/solutions/download-link'
  var ACTIVITY_ENDPOINT = '/docs-activity'
  var MAX_SOLUTIONS = 50
  var MAX_STEPS = 100
  // Same validation as docs-site lib/solutions-progress.mjs.
  var ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/
  var VERSION_RE = /^v\d+\.\d+\.\d+$/
  var FUTURE_SKEW_MS = 5 * 60 * 1000
  var PLATFORMS = ['local', 'kubernetes', 'cloud']
  var SCHEMA_VERSION = 2
  var ISO_RE = /^\d{4}-\d{2}-\d{2}(T|$)/
  var REMOTE_TTL_MS = 60 * 1000
  var PENDING_TTL_MS = 15 * 60 * 1000
  var PUT_DEBOUNCE_MS = 800

  // ---------------------------------------------------------------------------
  // Small utilities
  // ---------------------------------------------------------------------------

  function now () { return Date.now() }

  function isString (value) { return typeof value === 'string' && value.length > 0 }

  // Same as docs-site toMillis: a finite number, or an ISO 8601 string; a
  // numeric string is not a date. Null when unusable.
  function toTime (value) {
    if (typeof value === 'number') return isFinite(value) ? value : null
    if (typeof value === 'string' && ISO_RE.test(value)) {
      var parsed = Date.parse(value)
      return isFinite(parsed) ? parsed : null
    }
    return null
  }

  function isPlainObject (value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
  }

  function toArray (list) {
    var out = []
    if (!list) return out
    for (var i = 0; i < list.length; i++) out.push(list[i])
    return out
  }

  function clone (value) { return JSON.parse(JSON.stringify(value)) }

  function hasClass (el, name) {
    return !!(el && el.classList && el.classList.contains(name))
  }

  function attr (el, name) { return el && el.getAttribute ? el.getAttribute(name) : null }

  // The storage objects themselves, or null. Reading the `localStorage` global
  // throws a SecurityError in some browsers when site data is blocked, so it
  // is only ever touched inside a try. Every helper below accepts null.
  function localArea () {
    try { return typeof localStorage === 'undefined' ? null : localStorage } catch (e) { return null }
  }

  function sessionArea () {
    try { return typeof sessionStorage === 'undefined' ? null : sessionStorage } catch (e) { return null }
  }

  function readJSON (storage, key) {
    try {
      var raw = storage.getItem(key)
      return raw ? JSON.parse(raw) : null
    } catch (e) {
      return null
    }
  }

  function writeJSON (storage, key, value) {
    try {
      storage.setItem(key, JSON.stringify(value))
      return true
    } catch (e) {
      return false
    }
  }

  function readString (storage, key) {
    try { return storage.getItem(key) } catch (e) { return null }
  }

  function writeString (storage, key, value) {
    try {
      storage.setItem(key, value)
      return true
    } catch (e) {
      return false
    }
  }

  function removeKey (storage, key) {
    try { storage.removeItem(key) } catch (e) { /* ignore */ }
  }

  function hasAuthHint () {
    return /(?:^|;\s*)rp_docs_auth=1(?:;|$)/.test(document.cookie)
  }

  function dispatch (name, detail) {
    var event
    try {
      event = new CustomEvent(name, { detail: detail })
    } catch (e) {
      try {
        event = document.createEvent('CustomEvent')
        event.initCustomEvent(name, false, false, detail)
      } catch (err) {
        return
      }
    }
    window.dispatchEvent(event)
  }

  // ---------------------------------------------------------------------------
  // Analytics
  // ---------------------------------------------------------------------------

  function track (name, props) {
    var payload = {}
    if (props) {
      for (var key in props) {
        if (Object.prototype.hasOwnProperty.call(props, key) && props[key] !== undefined && props[key] !== null) {
          payload[key] = props[key]
        }
      }
    }
    try {
      if (window.heap && typeof window.heap.track === 'function') window.heap.track(name, payload)
    } catch (e) { /* analytics must never break the page */ }
    try {
      window.dataLayer = window.dataLayer || []
      var entry = { event: name }
      for (var k in payload) if (Object.prototype.hasOwnProperty.call(payload, k)) entry[k] = payload[k]
      window.dataLayer.push(entry)
    } catch (e) { /* ignore */ }
  }

  // ---------------------------------------------------------------------------
  // Store
  // ---------------------------------------------------------------------------

  var memoryStore = null
  // Bumped on every local change (this tab's edits and other tabs' writes), so
  // a PUT can tell whether its answer is already stale when it arrives.
  var localRev = 0
  // Result of the last write of the store: null before any write, then
  // true/false. Drives "Saved on this device" versus the storage warning.
  var lastWriteOk = null

  function emptyStore () { return { v: SCHEMA_VERSION, updatedAt: 0, solutions: {} } }

  function isId (value) { return isString(value) && ID_RE.test(value) }
  function isVersion (value) { return isString(value) && VERSION_RE.test(value) }

  // Timestamps from the future (clock skew, tampering) are capped at now + 5
  // minutes so one bad record cannot win every merge forever.
  function clampTime (value, nowMs) {
    var ms = toTime(value)
    if (ms === null) return null
    var max = nowMs + FUTURE_SKEW_MS
    return ms > max ? max : ms
  }

  function minTime (a, b) {
    if (a === null || a === undefined) return b === null || b === undefined ? null : b
    if (b === null || b === undefined) return a
    return Math.min(a, b)
  }

  function maxTime (a, b) {
    if (a === null || a === undefined) return b === null || b === undefined ? null : b
    if (b === null || b === undefined) return a
    return Math.max(a, b)
  }

  function byId (x, y) { return x < y ? -1 : x > y ? 1 : 0 }

  // v1 list: ordered de-duplicated valid step ids, the last MAX_STEPS kept.
  function normalizeStepList (list) {
    var out = []
    var seen = {}
    if (!Array.isArray(list)) return out
    for (var i = 0; i < list.length; i++) {
      var step = list[i]
      if (isId(step) && !seen[step]) {
        seen[step] = true
        out.push(step)
      }
    }
    return out.length > MAX_STEPS ? out.slice(out.length - MAX_STEPS) : out
  }

  // At most MAX_STEPS entries, the most recently set first (ties by id), with
  // the keys emitted in id order. Same as docs-site capSteps.
  function capSteps (steps) {
    var ids = Object.keys(steps)
    if (ids.length > MAX_STEPS) {
      ids.sort(function (x, y) { return (steps[y].at - steps[x].at) || byId(x, y) })
      ids = ids.slice(0, MAX_STEPS)
    }
    ids.sort()
    var out = {}
    for (var i = 0; i < ids.length; i++) out[ids[i]] = { done: steps[ids[i]].done, at: steps[ids[i]].at }
    return out
  }

  // v2 `steps` when it is an object; otherwise v1 `completedSteps`, each step
  // stamped at the record's updatedAt. Invalid ids and entries are dropped.
  function normalizeSteps (raw, updatedAt, nowMs) {
    var out = {}
    var id
    if (isPlainObject(raw.steps)) {
      for (id in raw.steps) {
        if (!Object.prototype.hasOwnProperty.call(raw.steps, id)) continue
        var entry = raw.steps[id]
        if (!isId(id) || !isPlainObject(entry) || typeof entry.done !== 'boolean') continue
        var at = clampTime(entry.at, nowMs)
        out[id] = { done: entry.done, at: at === null ? 0 : at }
      }
    } else {
      var list = normalizeStepList(raw.completedSteps)
      for (var i = 0; i < list.length; i++) out[list[i]] = { done: true, at: updatedAt }
    }
    return capSteps(out)
  }

  // A completion stops counting once any step was un-marked after it.
  function validCompletion (completedAt, steps) {
    if (completedAt === null || completedAt === undefined) return null
    for (var id in steps) {
      if (Object.prototype.hasOwnProperty.call(steps, id) && !steps[id].done && steps[id].at > completedAt) return null
    }
    return completedAt
  }

  function normalizeRecord (raw, nowMs) {
    if (!isPlainObject(raw)) return null
    nowMs = nowMs || now()
    var updated = clampTime(raw.updatedAt, nowMs)
    if (updated === null) updated = 0
    var steps = normalizeSteps(raw, updated, nowMs)
    return {
      steps: steps,
      currentStep: isId(raw.currentStep) ? raw.currentStep : null,
      startedAt: clampTime(raw.startedAt, nowMs),
      updatedAt: updated,
      completedAt: validCompletion(clampTime(raw.completedAt, nowMs), steps),
      solutionVersion: isVersion(raw.solutionVersion) ? raw.solutionVersion : null,
    }
  }

  // Done step ids, oldest mark first (ties by id). Same as docs-site
  // completedStepIds.
  function completedStepIds (record) {
    var steps = record && isPlainObject(record.steps) ? record.steps : {}
    return Object.keys(steps)
      .filter(function (id) { return steps[id] && steps[id].done === true })
      .sort(function (x, y) { return (steps[x].at - steps[y].at) || byId(x, y) })
  }

  // The time to stamp a local edit of one step: now, but always after the
  // entry it replaces, so a mark and an un-mark inside the same millisecond
  // still apply in order (a tie would otherwise go to done).
  function editTime (record, id) {
    var t = now()
    var prev = record && record.steps && record.steps[id]
    return prev && prev.at >= t ? prev.at + 1 : t
  }

  function isDone (record, id) {
    return !!(record && record.steps && record.steps[id] && record.steps[id].done === true)
  }

  // Keep at most 50 solutions and a serialized document of at most 32 KiB,
  // evicting the smallest updatedAt first (ties by id). Same as docs-site
  // finalize().
  var MAX_BYTES = 32768

  function buildStore (solutions, ids, updatedAt, prefs) {
    var kept = {}
    var latest = toTime(updatedAt)
    if (latest === null) latest = 0
    var sorted = ids.slice().sort()
    for (var i = 0; i < sorted.length; i++) {
      kept[sorted[i]] = solutions[sorted[i]]
      latest = maxTime(latest, kept[sorted[i]].updatedAt)
    }
    var doc = { v: SCHEMA_VERSION, updatedAt: latest, solutions: kept }
    if (prefs && Object.keys(prefs).length) doc.prefs = prefs
    return doc
  }

  function finalizeStore (solutions, updatedAt, prefs) {
    var ids = Object.keys(solutions).sort(function (x, y) {
      var xm = toTime(solutions[x].updatedAt) || 0
      var ym = toTime(solutions[y].updatedAt) || 0
      return (ym - xm) || (x < y ? -1 : 1)
    }).slice(0, MAX_SOLUTIONS)
    var doc = buildStore(solutions, ids, updatedAt, prefs)
    while (ids.length > 1 && JSON.stringify(doc).length > MAX_BYTES) {
      ids = ids.slice(0, -1)
      doc = buildStore(solutions, ids, updatedAt, prefs)
    }
    return doc
  }

  // Lenient read, like docs-site normalizeStoredProgress: never null, bad keys
  // and records dropped, the rest kept.
  function normalizeStore (raw, nowMs) {
    nowMs = nowMs || now()
    if (!isPlainObject(raw)) return finalizeStore({}, null)
    var prefs = normalizePrefs(raw.prefs, nowMs)
    if (raw.solutions !== undefined && !isPlainObject(raw.solutions)) {
      return finalizeStore({}, clampTime(raw.updatedAt, nowMs), prefs)
    }
    var solutions = {}
    var source = raw.solutions || {}
    for (var id in source) {
      if (!Object.prototype.hasOwnProperty.call(source, id) || !isId(id)) continue
      var record = normalizeRecord(source[id], nowMs)
      if (record) solutions[id] = record
    }
    return finalizeStore(solutions, clampTime(raw.updatedAt, nowMs), prefs)
  }

  // ---- preferences (same rules as docs-site normalizePrefs / mergePrefs) ----

  function normalizePlatform (raw, nowMs) {
    if (!isPlainObject(raw) || PLATFORMS.indexOf(raw.value) === -1) return null
    var at = clampTime(raw.at, nowMs)
    return at === null ? null : { value: raw.value, at: at }
  }

  var PREFS = { platform: normalizePlatform }

  function normalizePrefs (raw, nowMs) {
    var out = {}
    if (!isPlainObject(raw)) return out
    nowMs = nowMs || now()
    for (var key in PREFS) {
      if (!Object.prototype.hasOwnProperty.call(PREFS, key)) continue
      var entry = PREFS[key](raw[key], nowMs)
      if (entry) out[key] = entry
    }
    return out
  }

  // Per entry: the later `at` wins; a tie goes to the incoming side.
  function mergePrefs (existing, incoming, nowMs) {
    var a = normalizePrefs(existing, nowMs)
    var b = normalizePrefs(incoming, nowMs)
    var out = {}
    for (var key in PREFS) {
      if (!Object.prototype.hasOwnProperty.call(PREFS, key)) continue
      var x = a[key]
      var y = b[key]
      if (x && y) out[key] = y.at >= x.at ? y : x
      else if (x || y) out[key] = x || y
    }
    return out
  }

  // A record as handed to callers: a copy, plus the derived completedSteps.
  function view (record) {
    if (!record) return null
    var out = clone(record)
    out.completedSteps = completedStepIds(record)
    return out
  }

  function readDisk () { return normalizeStore(readJSON(localArea(), STORE_KEY)) }

  function loadStore () {
    if (memoryStore) return memoryStore
    memoryStore = readDisk()
    return memoryStore
  }

  // Merge with what is on disk before writing, so another tab's progress
  // saved since this page loaded is never overwritten.
  function persistStore (store) {
    memoryStore = mergeStores(readDisk(), store)
    lastWriteOk = writeJSON(localArea(), STORE_KEY, memoryStore)
    dispatch('docs-solutions:change', { store: getState() })
    return memoryStore
  }

  function clearLocal () {
    memoryStore = emptyStore()
    localRev++
    removeKey(localArea(), STORE_KEY)
    removeKey(localArea(), DIRTY_KEY)
    removeKey(sessionArea(), REMOTE_CACHE_KEY)
    dispatch('docs-solutions:change', { store: emptyStore() })
  }

  function rawRecord (id) {
    var store = loadStore()
    return store.solutions[id] ? clone(store.solutions[id]) : null
  }

  function getRecord (id) { return view(loadStore().solutions[id] || null) }

  function setRecord (id, record) {
    var store = clone(loadStore())
    record.updatedAt = record.updatedAt || now()
    store.solutions[id] = normalizeRecord(record)
    if (store.solutions[id].updatedAt > store.updatedAt) store.updatedAt = store.solutions[id].updatedAt
    localRev++
    return persistStore(store)
  }

  function isDirty () { return readString(localArea(), DIRTY_KEY) === '1' }
  // In memory too, so a browser that refuses the write still retries within
  // this page view.
  var dirtyInMemory = false
  function markDirty () { dirtyInMemory = true; writeString(localArea(), DIRTY_KEY, '1') }
  function clearDirty () { dirtyInMemory = false; removeKey(localArea(), DIRTY_KEY) }
  function dirty () { return dirtyInMemory || isDirty() }

  // ---------------------------------------------------------------------------
  // Merge (shared contract with docs-site; see merge-vectors.json)
  // ---------------------------------------------------------------------------

  // Per step: the later `at` wins; on a tie, done wins. Commutative.
  function mergeSteps (a, b) {
    var out = {}
    var id
    for (id in a) if (Object.prototype.hasOwnProperty.call(a, id)) out[id] = a[id]
    for (id in b) {
      if (!Object.prototype.hasOwnProperty.call(b, id)) continue
      var x = out[id]
      var y = b[id]
      if (!x) out[id] = y
      else if (x.at !== y.at) out[id] = x.at > y.at ? x : y
      else out[id] = { done: x.done || y.done, at: x.at }
    }
    return capSteps(out)
  }

  // mergeRecord(existing, incoming): the incoming record wins ties on updatedAt
  // for currentStep and solutionVersion, exactly like docs-site
  // mergeSolutionProgress, so mergeStores(remote, local) here and
  // mergeAll(stored, clientBody) there produce one result.
  function mergeRecord (existing, incoming, nowMs) {
    nowMs = nowMs || now()
    var a = existing ? normalizeRecord(existing, nowMs) : null
    var b = incoming ? normalizeRecord(incoming, nowMs) : null
    if (!a) return b
    if (!b) return a
    var later = b.updatedAt >= a.updatedAt ? b : a
    var earlier = later === a ? b : a
    var versionsDiffer = !!(a.solutionVersion && b.solutionVersion && a.solutionVersion !== b.solutionVersion)
    var steps = mergeSteps(a.steps, b.steps)
    return {
      steps: steps,
      currentStep: later.currentStep || earlier.currentStep || null,
      startedAt: minTime(a.startedAt, b.startedAt),
      updatedAt: Math.max(a.updatedAt, b.updatedAt),
      // A completion recorded against a different version of the solution, or
      // followed by an un-mark, is not a completion of this one.
      completedAt: versionsDiffer ? null : validCompletion(minTime(a.completedAt, b.completedAt), steps),
      solutionVersion: later.solutionVersion || earlier.solutionVersion || null,
    }
  }

  function mergeStores (existing, incoming, nowMs) {
    nowMs = nowMs || now()
    existing = normalizeStore(existing, nowMs)
    incoming = normalizeStore(incoming, nowMs)
    var solutions = {}
    var ids = {}
    var id
    for (id in existing.solutions) if (Object.prototype.hasOwnProperty.call(existing.solutions, id)) ids[id] = true
    for (id in incoming.solutions) if (Object.prototype.hasOwnProperty.call(incoming.solutions, id)) ids[id] = true
    for (id in ids) {
      var record = mergeRecord(existing.solutions[id], incoming.solutions[id], nowMs)
      if (record) solutions[id] = record
    }
    return finalizeStore(solutions, maxTime(existing.updatedAt, incoming.updatedAt), mergePrefs(existing.prefs, incoming.prefs, nowMs))
  }

  function getState () {
    var store = clone(loadStore())
    for (var id in store.solutions) {
      if (Object.prototype.hasOwnProperty.call(store.solutions, id)) store.solutions[id] = view(store.solutions[id])
    }
    return store
  }

  function getPrefs () { return clone(loadStore().prefs || {}) }

  // Record one preference: setPref('platform', 'kubernetes'). Stamped after
  // the entry it replaces, like a step edit. Returns false, and stores nothing,
  // for a value the checks reject.
  function setPref (name, value) {
    var store = clone(loadStore())
    var prefs = store.prefs || {}
    var prev = prefs[name]
    var t = now()
    if (prev && prev.at >= t) t = prev.at + 1
    var raw = {}
    if (name === 'platform') raw.platform = { value: value, at: t }
    var entry = normalizePrefs(raw, t)[name]
    if (!entry) return false
    prefs[name] = entry
    store.prefs = prefs
    localRev++
    persistStore(store)
    markDirty()
    scheduleSync()
    if (name === 'platform') refreshRunPlatform()
    return true
  }

  // ---------------------------------------------------------------------------
  // Page context
  // ---------------------------------------------------------------------------

  var body = document.body
  var solutionId = attr(body, 'data-solution-id')
  var isOverview = hasClass(body, 'solution')
  var isStep = hasClass(body, 'solution-step')
  var isSolutionPage = !!solutionId && (isOverview || isStep)
  var stepId = attr(body, 'data-step-id') || null
  var pageVersion = attr(body, 'data-solution-version') || null
  // 'authenticated' (gated), 'public' (ungated) or 'none' (no downloads at
  // all), straight from the record. The bundle CTA is built from the same
  // value, and the snippet controls follow it so the two can never disagree.
  var downloadPolicy = attr(body, 'data-solution-download') || 'authenticated'
  // A draft has no release, so its downloads are locked. TEMPORARY, preview
  // only: a draft the catalog marks draftDownloads (draft_downloads) serves
  // from its draft release, so every signed-in flow can be tested before
  // anything is published. Remove the second clause at go-live.
  var isDraft = attr(body, 'data-solution-status') === 'draft' &&
    attr(body, 'data-solution-draft-downloads') !== 'true'
  var component = attr(body, 'data-component') || null

  function $ (selector, root) { return (root || document).querySelector(selector) }
  function $$ (selector, root) { return toArray((root || document).querySelectorAll(selector)) }

  // Step ids and urls, in order, from the rendered step lists.
  var stepIndex = null
  function steps () {
    if (stepIndex) return stepIndex
    var ids = []
    var urls = {}
    var titles = {}
    var seen = {}
    // Step ids and urls come from the sidebar entries (nav-tree-solution:
    // data-sol-nav-step + data-sol-nav-url, present on every solution page)
    // and from the overview's Steps list (solution-steps: data-sol-step-id +
    // data-sol-step-url). An id can appear in both; keep the first order seen
    // and take the url from whichever element carries one.
    $$('[data-sol-step-id], [data-sol-nav-step]').forEach(function (el) {
      var id = attr(el, 'data-sol-step-id') || attr(el, 'data-sol-nav-step')
      if (!isString(id)) return
      if (!seen[id]) {
        seen[id] = true
        ids.push(id)
      }
      var url = attr(el, 'data-sol-step-url') || attr(el, 'data-sol-nav-url')
      if (url && !urls[id]) urls[id] = url
      var title = $('.sol-nav-step-title', el) || $('.sol-step-title', el)
      if (title && !titles[id] && title.textContent) titles[id] = String(title.textContent).trim()
    })
    stepIndex = { ids: ids, urls: urls, titles: titles }
    return stepIndex
  }

  function countDone (record, ids) {
    if (!record) return 0
    var count = 0
    for (var i = 0; i < ids.length; i++) {
      if (isDone(record, ids[i])) count++
    }
    return count
  }

  function allDone (record, ids) {
    return ids.length > 0 && countDone(record, ids) === ids.length
  }

  // First step of the current version that is not done, else null.
  function firstIncomplete (record, ids) {
    for (var i = 0; i < ids.length; i++) if (!isDone(record, ids[i])) return ids[i]
    return null
  }

  // completedAt against the page's own step list.
  //
  // A completion stamped against another version of the solution belongs to
  // that version: it is left alone on load (it is still true that the reader
  // finished that version, and the lead lists rely on it), never counts as a
  // completion of this one, and is replaced when the reader finishes this
  // version. Un-marks clear a completion through the merge itself (see
  // validCompletion), so nothing here ever has to clear one.
  function staleCompletion (record) {
    return !!(record && record.solutionVersion && pageVersion && record.solutionVersion !== pageVersion)
  }

  function hasCompletion (record) {
    return !!record && record.completedAt !== null && record.completedAt !== undefined && !staleCompletion(record)
  }

  // Every current step done but no completion stamped (progress merged in from
  // two devices, or a stamp the merge dropped because the other copy was for a
  // different version): stamp it at the latest step change, a time every
  // device computes the same way. Returns true when it changed the record.
  function stampCompletion (record, ids) {
    if (!record || !ids.length || staleCompletion(record) || !allDone(record, ids)) return false
    if (record.completedAt !== null && record.completedAt !== undefined) return false
    var latest = 0
    for (var id in record.steps) {
      if (!Object.prototype.hasOwnProperty.call(record.steps, id)) continue
      if (record.steps[id].at > latest) latest = record.steps[id].at
    }
    record.completedAt = latest || now()
    return true
  }

  function baseProps (extra) {
    var props = { solution_id: solutionId, solution_version: pageVersion, component: component }
    if (stepId) props.step_id = stepId
    if (extra) for (var k in extra) if (Object.prototype.hasOwnProperty.call(extra, k)) props[k] = extra[k]
    return props
  }

  // ---------------------------------------------------------------------------
  // Toast + sync state
  // ---------------------------------------------------------------------------

  // `isError` toasts use role=alert and stay long enough to read a sentence
  // with a pointer in it.
  function toast (message, isError) {
    if (!body || !document.createElement) return
    var el = document.createElement('div')
    el.className = 'sol-toast' + (isError ? ' is-error' : '')
    el.setAttribute('role', isError ? 'alert' : 'status')
    el.textContent = message
    body.appendChild(el)
    setTimeout(function () { el.classList.add('is-visible') }, 10)
    setTimeout(function () {
      el.classList.remove('is-visible')
      setTimeout(function () { if (el.parentNode) el.parentNode.removeChild(el) }, 250)
    }, isError ? 10000 : 4000)
  }

  // Whether the last sync status was a failure. A signed-in reader's Save
  // button exists only to retry one (render).
  var syncError = false

  function setSyncState (text, isError) {
    syncError = !!isError
    $$('[data-sol-sync-state]').forEach(function (el) {
      el.textContent = text || ''
      if (el.classList) el.classList[isError ? 'add' : 'remove']('is-error')
    })
  }

  // ---------------------------------------------------------------------------
  // Remote sync
  // ---------------------------------------------------------------------------

  var putTimer = null
  var pendingPut = null

  function readRemoteCache () {
    var cached = readJSON(sessionArea(), REMOTE_CACHE_KEY)
    if (cached && cached.at && now() - cached.at < REMOTE_TTL_MS && cached.store) return normalizeStore(cached.store)
    return null
  }

  function writeRemoteCache (store) {
    writeJSON(sessionArea(), REMOTE_CACHE_KEY, { at: now(), store: store })
  }

  function fetchRemote () {
    var cached = readRemoteCache()
    if (cached) return Promise.resolve(cached)
    if (typeof fetch !== 'function') return Promise.resolve(null)
    return fetch(PROGRESS_ENDPOINT, { credentials: 'include', headers: { Accept: 'application/json' } })
      .then(function (res) {
        if (res.status === 401) return null
        if (res.status === 204 || res.status === 404) return emptyStore()
        if (!res.ok) return null
        return res.json().then(function (data) {
          var store = normalizeStore(data && data.solutions ? data : (data && data.progress) || emptyStore())
          writeRemoteCache(store)
          return store
        })
      })
      .catch(function () { return null })
  }

  function putStore (store) {
    if (typeof fetch !== 'function') return Promise.resolve(false)
    var payload = { v: SCHEMA_VERSION, updatedAt: store.updatedAt || now(), solutions: store.solutions }
    if (store.prefs && Object.keys(store.prefs).length) payload.prefs = store.prefs
    var sentRev = localRev
    setSyncState('Saving...')
    var request = fetch(PROGRESS_ENDPOINT, {
      method: 'PUT',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(payload),
    })
      .then(function (res) {
        // Any non-2xx leaves the dirty flag set so the next page load retries
        // (409 profile_not_ready, 429 rate limited, 5xx, or a stale session).
        if (res.status === 401) {
          markDirty()
          setSyncState('Sign in to sync', true)
          return false
        }
        if (res.status === 409 || res.status === 429) {
          markDirty()
          setSyncState('Not synced yet', true)
          return false
        }
        if (!res.ok) {
          markDirty()
          setSyncState('Not synced', true)
          return false
        }
        return res.json().then(function (data) {
          // The server answers with the merged store, either at the top level
          // or under `progress` (the same shape GET returns).
          var body = data && data.solutions ? data : (data && data.progress && data.progress.solutions ? data.progress : null)
          return accepted(normalizeStore(body || payload))
        }, function () {
          // 2xx with no JSON body: the server accepted what we sent.
          return accepted(normalizeStore(payload))
        })
      })
      .catch(function () {
        markDirty()
        setSyncState('Offline, saved on this device', true)
        return false
      })
    // The answer reflects what was sent, not what happened here since: merge
    // it into the current local state rather than replacing it, and if a step
    // was marked (or anything else changed) while the PUT was in flight, stay
    // dirty and send again.
    function accepted (serverStore) {
      writeRemoteCache(serverStore)
      persistStore(mergeStores(serverStore, loadStore()))
      if (localRev !== sentRev) {
        markDirty()
        scheduleSync()
        setSyncState('Saving...')
        return true
      }
      clearDirty()
      setSyncState('Saved to your account')
      return true
    }
    pendingPut = request.then(function (ok) { pendingPut = null; render(); return ok })
    return pendingPut
  }

  function scheduleSync () {
    if (!hasAuthHint()) return
    if (putTimer) clearTimeout(putTimer)
    putTimer = setTimeout(function () {
      putTimer = null
      // One PUT at a time. A change made after the in-flight PUT was sent
      // bumps localRev, and its answer then schedules the follow-up itself.
      if (pendingPut) return
      putStore(loadStore())
    }, PUT_DEBOUNCE_MS)
  }

  function save () {
    if (!hasAuthHint()) {
      openSignin('save')
      return Promise.resolve(false)
    }
    markDirty()
    if (putTimer) { clearTimeout(putTimer); putTimer = null }
    return putStore(loadStore()).then(function (ok) {
      if (ok) {
        toast('Progress saved')
        track('solution_save_progress', baseProps({ intent: 'save' }))
      }
      return ok
    })
  }

  var syncPromise = null

  function syncOnLoad () {
    var signedIn = hasAuthHint()
    var previous = readString(localArea(), HINT_KEY)
    if (!signedIn) {
      // true -> false: the reader signed out, or the session cookie expired.
      // Synced progress lives in their account now; do not leave a copy on a
      // possibly shared device. Unsynced progress (dirty) exists nowhere else,
      // so it stays here as this device's anonymous progress, and the next
      // sign-in uploads it (it is a first sign-in again once the hint is
      // false).
      if (previous === 'true') {
        if (dirty()) removeKey(sessionArea(), REMOTE_CACHE_KEY)
        else clearLocal()
      }
      writeString(localArea(), HINT_KEY, 'false')
      syncPromise = Promise.resolve(false)
      return syncPromise
    }
    var firstSignIn = previous !== 'true'
    writeString(localArea(), HINT_KEY, 'true')
    // The first sign-in in this browser owes the server whatever was done
    // anonymously. Flag it before any request so a failed GET or PUT (503,
    // 409 profile not ready, offline) retries on the next load instead of
    // silently dropping the upload.
    if (firstSignIn) markDirty()
    syncPromise = fetchRemote().then(function (remote) {
      // 401 or a failed GET: keep local as is and try again next load.
      if (remote === null) return false
      // Same roles as the server's mergeAll(stored, clientBody): the server's
      // copy is `existing`, this device's copy is `incoming` and wins ties, so
      // what we PUT is what the server will compute (shared fixture rule).
      var merged = persistStore(mergeStores(remote, loadStore()))
      // The merged record can complete (or un-complete) against this page's
      // step list; keep completedAt honest before sending it anywhere.
      if (isSolutionPage) {
        var record = rawRecord(solutionId)
        if (stampCompletion(record, steps().ids)) {
          record.updatedAt = now()
          merged = setRecord(solutionId, record)
          markDirty()
        }
      }
      if (dirty()) return putStore(merged)
      render()
      return true
    })
    return syncPromise
  }

  // ---------------------------------------------------------------------------
  // Signed-in activity beacon (once per solution transition)
  // ---------------------------------------------------------------------------

  function recordActivity (event) {
    if (!hasAuthHint() || !solutionId || typeof fetch !== 'function') return
    var key = solutionId + ':' + event
    var sent = readJSON(localArea(), ACTIVITY_KEY) || []
    if (sent.indexOf(key) !== -1) return
    sent.push(key)
    writeJSON(localArea(), ACTIVITY_KEY, sent.slice(-200))
    try {
      fetch(ACTIVITY_ENDPOINT, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        // Only the solution transition. The per-page beacon in
        // 27-docs-activity.js already reports the pageview itself.
        body: JSON.stringify({ solution: { id: solutionId, event: event } }),
        keepalive: true,
      }).catch(function () { /* best effort */ })
    } catch (e) { /* never break the page */ }
  }

  // ---------------------------------------------------------------------------
  // Progress operations
  // ---------------------------------------------------------------------------

  function newRecord (version) {
    var t = now()
    return { steps: {}, currentStep: null, startedAt: t, updatedAt: t, completedAt: null, solutionVersion: version || null }
  }

  function setCurrent (id, step, version) {
    id = id || solutionId
    step = step || stepId
    version = version || pageVersion
    if (!id || !step) return getRecord(id)
    var record = rawRecord(id)
    var started = false
    if (!record) {
      record = newRecord(version)
      started = true
    }
    var changed = started || record.currentStep !== step
    record.currentStep = step
    // Every step may be done without a stamp (merged from two devices): stamp
    // it on load.
    if (id === solutionId && stampCompletion(record, steps().ids)) changed = true
    if (changed) {
      record.updatedAt = now()
      setRecord(id, record)
      markDirty()
      scheduleSync()
    }
    if (started) {
      track('solution_start', baseProps())
      recordActivity('started')
    }
    render()
    return getRecord(id)
  }

  function markComplete (id, step, version) {
    id = id || solutionId
    step = step || stepId
    version = version || pageVersion
    if (!id || !step) return getRecord(id)
    var record = rawRecord(id) || newRecord(version)
    var t = now()
    var wasComplete = isDone(record, step)
    // Judged before the version is updated: a completion of an older version
    // is not a completion of this one.
    var hadCompletion = hasCompletion(record)
    t = editTime(record, step)
    record.steps[step] = { done: true, at: t }
    record.currentStep = step
    record.solutionVersion = version || record.solutionVersion
    record.updatedAt = t
    var ids = id === solutionId ? steps().ids : []
    var finished = !hadCompletion && allDone(record, ids)
    if (finished) record.completedAt = t
    setRecord(id, record)
    // A copy on disk from the older version makes the merge drop the new
    // stamp (different versions); stamp once more against the merged record.
    if (finished) {
      var settled = rawRecord(id)
      if (stampCompletion(settled, ids)) setRecord(id, settled)
    }
    markDirty()
    scheduleSync()
    if (!wasComplete) track('solution_step_complete', baseProps({ step_id: step }))
    if (finished) {
      track('solution_complete', baseProps({ duration_ms: record.startedAt ? t - record.startedAt : null }))
      recordActivity('completed')
    }
    render()
    return getRecord(id)
  }

  function unmarkComplete (id, step) {
    id = id || solutionId
    step = step || stepId
    if (!id || !step) return getRecord(id)
    var record = rawRecord(id)
    if (!record) return null
    if (!isDone(record, step)) return getRecord(id)
    var t = editTime(record, step)
    // Recorded, not deleted: the un-mark has to win over any copy (another
    // device, the server) that still has the step done from before.
    record.steps[step] = { done: false, at: t }
    record.completedAt = null
    record.updatedAt = t
    setRecord(id, record)
    markDirty()
    scheduleSync()
    render()
    return getRecord(id)
  }

  // ---------------------------------------------------------------------------
  // Auth gates
  // ---------------------------------------------------------------------------

  function authAvailable () {
    if (hasAuthHint()) return true
    if (window.isUiPreview) return true
    if (window.__KAPA_LOGIN_URL) return true
    var account = $('[data-docs-account]')
    return !!(account && !account.hidden)
  }

  var SIGNIN_COPY = {
    save: {
      title: 'Sign in to save your progress',
      lead: 'Your progress is kept on this device. Sign in to keep it across devices and pick up where you left off.',
      cta: 'Sign in and save',
    },
    download: {
      title: 'Download the tested build',
      lead: downloadLead(),
      cta: 'Sign in and download',
    },
    // Download and run: back from sign-in, the page shows the command, which
    // downloads the build itself. The browser downloads nothing.
    run: {
      title: 'Download and run the tested build',
      lead: 'Sign in to get a command that downloads this solution and starts it in one step. Signing in also keeps your progress across devices.',
      cta: 'Sign in and get the command',
    },
  }

  // What the zip gives that the pages do not: the whole tree at the version
  // that passed its recorded test run. Each fact is named only when the record
  // carries it, so a missing count or platform list never leaves a gap.
  function downloadLead () {
    var count = parseInt(attr(body, 'data-solution-file-count'), 10)
    var testedOn = attr(body, 'data-solution-tested-on')
    // "this solution", not its title: the dialog opens on the solution's own
    // page, and a long title made the sentence hard to read.
    var what = (count > 0 ? 'all ' + count + ' files' : 'every file') +
      ' for this solution' + (pageVersion ? ' (' + pageVersion + ')' : '')
    var tested = testedOn
      ? ': the same file tree that passed its recorded test run on ' + testedOn
      : ': the same file tree that passed its recorded test run'
    return 'Get ' + what + ' in one zip' + tested + '. Signing in also keeps your progress across devices.'
  }

  // One file from the solution rather than the whole bundle: the copy names it,
  // and the return path carries the path so the download can resume itself.
  function fileSigninCopy (filePath) {
    return {
      title: 'Sign in to download ' + filePath,
      lead: 'Get this file, or the whole tested build in one zip, and keep your progress across devices.',
      cta: 'Sign in and download',
    }
  }

  function intentReturnTo (intent, filePath) {
    var returnTo = window.location.pathname + '?intent=' + intent
    if (stepId) returnTo += '&step=' + encodeURIComponent(stepId)
    if ((intent === 'download' || intent === 'run') && pageVersion) returnTo += '&version=' + encodeURIComponent(pageVersion)
    if (intent === 'download' && filePath) returnTo += '&path=' + encodeURIComponent(filePath)
    return returnTo
  }

  function openSignin (intent, filePath) {
    // A draft has nothing to download, so signing in can only be for saving.
    intent = (intent === 'download' || intent === 'run') && !isDraft ? intent : 'save'
    if (intent !== 'download') filePath = null
    if (!authAvailable()) {
      toast(lastWriteOk === false
        ? 'Progress is kept on this page only: this browser is blocking site storage.'
        : 'Progress is saved on this device.')
      return false
    }
    writeJSON(sessionArea(), PENDING_KEY, {
      intent: intent,
      solution: solutionId,
      step: stepId,
      version: pageVersion,
      path: filePath || undefined,
      at: now(),
    })
    track('solution_login_cta_click', baseProps({ intent: intent, path: filePath || undefined }))
    var copy = filePath ? fileSigninCopy(filePath) : SIGNIN_COPY[intent]
    dispatch('docs-account:open-signin', {
      title: copy.title,
      lead: copy.lead,
      cta: copy.cta,
      returnTo: intentReturnTo(intent, filePath),
    })
    return true
  }

  function downloadUrl (version) {
    var link = $('[data-sol-download]')
    var href = link && link.getAttribute('href')
    if (href) return href
    return DOWNLOAD_ENDPOINT + '?solution=' + encodeURIComponent(solutionId || '') +
      '&version=' + encodeURIComponent(version || pageVersion || '') +
      '&return=' + encodeURIComponent(window.location.pathname)
  }

  // The same endpoint as the bundle, for one file: it answers with a
  // Content-Disposition filename matching the repo's own filename.
  function fileDownloadUrl (filePath, version) {
    return DOWNLOAD_ENDPOINT + '?solution=' + encodeURIComponent(solutionId || '') +
      '&version=' + encodeURIComponent(version || pageVersion || '') +
      '&path=' + encodeURIComponent(filePath || '') +
      '&return=' + encodeURIComponent(window.location.pathname)
  }

  function startDownload (url) {
    try { window.location.assign(url) } catch (e) { /* ignore */ }
  }

  // ---------------------------------------------------------------------------
  // Download and run (solution-code-download.hbs)
  // ---------------------------------------------------------------------------

  // A signed-in click asks docs-site for a ten-minute signed link and shows
  //   curl -fsSL "<url>" -o <slug>.zip && unzip -q <slug>.zip && cd <slug> && make up
  // (make k8s-up for a reader on the Kubernetes tab). The command is pasted
  // into a shell, so the URL is used only when it is exactly the shape
  // docs-site mints: an http(s) origin, then
  //   /solutions/get/<solution>/<version>/<expires>/<signature>
  // (solutions-download-link.mjs). Nothing that could close the double quotes
  // or expand ($, `, \) matches, and the slug is an ID_RE id. Never piped to
  // a shell.
  var RUN_URL_RE = /^https?:\/\/[A-Za-z0-9.-]+(?::\d+)?\/solutions\/get\/[a-z0-9][a-z0-9-]*\/v[0-9][0-9A-Za-z.+-]*\/\d{1,12}\/[A-Za-z0-9_-]{22}$/
  // docs-site mints the link on the origin it was asked on, and signs that
  // origin, so a link for any other host is never one of ours.
  function isRunUrl (value) {
    return isString(value) && RUN_URL_RE.test(value) && value.indexOf(window.location.origin + '/solutions/get/') === 0
  }
  // tabs.js keeps the platform tab's label here (34-solution-platform.js).
  var TAB_PLATFORM_KEY = 'preferred-tab-platform'
  var RUN_ERRORS = {
    failed: 'Could not get the command. Try again, or use Download the complete example.',
    rate_limited: 'Too many downloads in a short time. Try again in a few minutes.',
  }
  var runPending = false
  // The command on show, so a second click hides it and a third shows it
  // again without minting a new link while that link still has time left
  // (it works for ten minutes; reuse it for eight, so a copied command has
  // two minutes to run). A platform change swaps the make target on the
  // same link (refreshRunPlatform).
  var RUN_REUSE_MS = 8 * 60 * 1000
  var runShown = null
  var runOpen = false
  var RUN_LABEL = 'Download and run'

  // The platform the reader works on: the saved preference first, then the
  // tab the tabs script remembers. Anything but Kubernetes runs make up.
  function runPlatform () {
    var pref = getPrefs().platform
    if (pref && isString(pref.value)) return pref.value
    return readString(localArea(), TAB_PLATFORM_KEY) === 'Kubernetes' ? 'kubernetes' : 'local'
  }

  function runCommand (url, platform) {
    return 'curl -fsSL "' + url + '" -o ' + solutionId + '.zip && unzip -q ' + solutionId + '.zip && cd ' +
      solutionId + ' && make ' + (platform === 'kubernetes' ? 'k8s-up' : 'up')
  }

  // The reader picked another platform tab: the command on show, or kept for
  // the next open, gets that platform's make target and note. The link is the
  // same for every platform, so no new one is minted.
  function refreshRunPlatform () {
    if (!runShown) return
    var platform = runPlatform()
    if (platform === runShown.platform) return
    runShown = { url: runShown.url, command: runCommand(runShown.url, platform), platform: platform, at: runShown.at }
    if (runOpen) showRunCommand($('[data-sol-download-run-output]'), runShown.command, platform)
  }

  function clearChildren (el) {
    while (el.firstChild) el.removeChild(el.firstChild)
  }

  function textEl (tag, className, text) {
    var node = document.createElement(tag)
    if (className) node.className = className
    node.textContent = text
    return node
  }

  function showRunError (out, code) {
    if (!out) return
    clearChildren(out)
    out.appendChild(textEl('p', 'sol-download-run-error', RUN_ERRORS[code] || RUN_ERRORS.failed))
    out.hidden = false
  }

  function copyRunCommand (button, command) {
    var clip = window.navigator && window.navigator.clipboard
    var done = function (label) {
      button.textContent = label
      setTimeout(function () { button.textContent = 'Copy' }, 2000)
    }
    if (!clip || typeof clip.writeText !== 'function') {
      done('Select and copy')
      return
    }
    clip.writeText(command).then(function () { done('Copied') }, function () { done('Select and copy') })
  }

  // Built with textContent only: the command and the note are never parsed
  // as markup.
  function showRunCommand (out, command, platform) {
    if (!out) return
    clearChildren(out)
    var pre = document.createElement('pre')
    pre.className = 'sol-download-run-command'
    pre.appendChild(textEl('code', '', command))
    var copy = textEl('button', 'sol-btn sol-btn--sm sol-download-run-copy', 'Copy')
    copy.setAttribute('type', 'button')
    copy.setAttribute('aria-label', 'Copy the command')
    copy.addEventListener('click', function () {
      copyRunCommand(copy, command)
      track('solution_download_run_copy', baseProps({ platform: platform }))
    })
    var note = document.createElement('p')
    note.className = 'sol-download-run-note'
    note.appendChild(textEl('span', '', platform === 'kubernetes'
      ? 'The link works for 10 minutes. You need Docker, kind, Helm, kubectl, and '
      : 'The link works for 10 minutes. You need Docker and '))
    note.appendChild(textEl('code', '', 'unzip'))
    note.appendChild(textEl('span', '', '.'))
    out.appendChild(pre)
    out.appendChild(copy)
    out.appendChild(note)
    out.hidden = false
  }

  function setRunLabel (button, text) {
    var label = button.querySelector('[data-sol-download-run-label]')
    if (label) label.textContent = text
  }

  // Open: the command shows and the button hides it. Closed: the button gets
  // the command (again).
  function setRunOpen (button, out, open) {
    runOpen = open
    button.setAttribute('aria-expanded', open ? 'true' : 'false')
    setRunLabel(button, open ? 'Hide command' : RUN_LABEL)
    if (!open && out) out.hidden = true
  }

  // Shown at once, so a slow link request never looks like a dead button.
  function showRunPending (out) {
    if (!out) return
    clearChildren(out)
    out.appendChild(textEl('p', 'sol-download-run-note', 'Getting your command\u2026'))
    out.hidden = false
  }

  function onRunClick (button) {
    if (isDraft || runPending) return
    var out = $('[data-sol-download-run-output]')
    if (runOpen) {
      setRunOpen(button, out, false)
      return
    }
    if (!hasAuthHint()) {
      openSignin('run')
      return
    }
    if (!isId(solutionId) || !isVersion(pageVersion)) {
      showRunError(out, 'failed')
      return
    }
    var platform = runPlatform()
    if (runShown && runShown.platform === platform && now() - runShown.at < RUN_REUSE_MS) {
      showRunCommand(out, runShown.command, platform)
      setRunOpen(button, out, true)
      return
    }
    runShown = null
    runPending = true
    button.setAttribute('aria-busy', 'true')
    setRunLabel(button, 'Getting command\u2026')
    showRunPending(out)
    fetch(DOWNLOAD_LINK_ENDPOINT, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ solution: solutionId, version: pageVersion }),
    }).then(function (res) {
      if (res.status === 401) return { signin: true }
      if (!res.ok) return { error: res.status === 429 ? 'rate_limited' : 'failed' }
      return res.json().then(function (data) {
        return data && isRunUrl(data.url) ? { url: data.url } : { error: 'failed' }
      }, function () { return { error: 'failed' } })
    }, function () {
      return { error: 'failed' }
    }).then(function (result) {
      runPending = false
      button.removeAttribute('aria-busy')
      setRunLabel(button, RUN_LABEL)
      if (result.signin) {
        // The hint cookie outlived the session: sign in again.
        if (out) out.hidden = true
        openSignin('run')
        return
      }
      if (result.error) {
        showRunError(out, result.error)
        track('solution_download_error', baseProps({ error: result.error, kind: 'run' }))
        return
      }
      // The reader may have switched platform tab while the link was minted.
      platform = runPlatform()
      var command = runCommand(result.url, platform)
      runShown = { url: result.url, command: command, platform: platform, at: now() }
      showRunCommand(out, command, platform)
      setRunOpen(button, out, true)
      track('solution_download', baseProps({ source: 'click', kind: 'run', platform: platform }))
    })
  }

  function stripIntentParams (params) {
    params.delete('intent')
    params.delete('step')
    params.delete('version')
    params.delete('path')
    params.delete('download_error')
    var qs = params.toString()
    try {
      window.history.replaceState({}, '', window.location.pathname + (qs ? '?' + qs : '') + window.location.hash)
    } catch (e) { /* ignore */ }
  }

  // Returning from sign-in with ?intent=save|download (the return_to we built
  // in openSignin). Runs once: the params are stripped whatever happens.
  function handleIntent () {
    var params
    try { params = new URLSearchParams(window.location.search) } catch (e) { return }
    var intent = params.get('intent')
    if (!intent) return
    var version = params.get('version')
    var filePath = params.get('path')
    var pending = readJSON(sessionArea(), PENDING_KEY)
    removeKey(sessionArea(), PENDING_KEY)
    stripIntentParams(params)
    if (!hasAuthHint()) return
    // The path has to match the pending record too, so a URL edited to point at
    // another file is no more trusted than a bookmarked one.
    var fresh = !!(pending && pending.intent === intent && pending.solution === solutionId &&
      pending.at && now() - pending.at < PENDING_TTL_MS &&
      (pending.path || '') === (filePath || ''))
    if (intent === 'save') {
      markDirty()
      ;(syncPromise || Promise.resolve(false)).then(function () {
        if (pendingPut) return pendingPut
        return putStore(loadStore())
      }).then(function (ok) {
        if (ok) toast('Progress saved')
        track('solution_save_progress', baseProps({ intent: 'return' }))
      })
      return
    }
    if (intent === 'run') {
      if (isDraft) return
      // Same replay guard as a download: a bookmarked or shared URL must not
      // mint a link on its own.
      var runButton = $('[data-sol-download-run-button]')
      if (!fresh || !runButton) {
        toast('You are signed in. Select Download and run to get the command.')
        return
      }
      onRunClick(runButton)
      return
    }
    if (intent === 'download') {
      if (isDraft) return
      // The pending record is the replay guard: a bookmarked or shared URL with
      // intent=download must not start a download on its own, with or without
      // a path. That also covers a sign-in trip docs-site started itself (a
      // middle-click or new-tab open of the link, which has no pending record
      // in this tab): say what to do next rather than nothing.
      if (!fresh) {
        toast(filePath
          ? 'You are signed in. Select Download on its code block to get ' + filePath + '.'
          : 'You are signed in. Select Download to get the complete example.')
        return
      }
      version = version || (pending && pending.version)
      if (filePath) {
        track('solution_download', baseProps({ source: 'intent', kind: 'file', path: filePath }))
        startDownload(fileDownloadUrl(filePath, version))
        return
      }
      track('solution_download', baseProps({ source: 'intent', kind: 'bundle' }))
      startDownload(downloadUrl(version))
    }
  }

  // docs-site sends a failed download navigation back here with a fixed code
  // (solutions-download.mjs `fail`). Say what happened, and point at the
  // steps, which show every file in full whether or not a download works.
  var DOWNLOAD_ERRORS = {
    bundle_not_ready: 'The complete example is not ready to download yet.',
    rate_limited: 'Too many downloads in a short time. Try again in a few minutes.',
    not_found: 'This download is not available for this version of the solution. Reload the page and try again.',
    file_too_large: 'That file is too large to download here.',
    bundle_too_large: 'The complete example is too large to download here.',
  }
  var DOWNLOAD_FALLBACK = ' Every file you need is also shown in full on the steps,' +
    ' and each step lists its files under Files for this step.'

  function handleDownloadError () {
    var params
    try { params = new URLSearchParams(window.location.search) } catch (e) { return }
    var code = params.get('download_error')
    if (!code) return
    params.delete('download_error')
    var qs = params.toString()
    try {
      window.history.replaceState({}, '', window.location.pathname + (qs ? '?' + qs : '') + window.location.hash)
    } catch (e) { /* ignore */ }
    var message = Object.prototype.hasOwnProperty.call(DOWNLOAD_ERRORS, code)
      ? DOWNLOAD_ERRORS[code]
      : 'The download did not work. Try again in a moment.'
    toast(message + DOWNLOAD_FALLBACK, true)
    track('solution_download_error', baseProps({ error: /^[a-z_]{1,40}$/.test(code) ? code : 'unknown' }))
  }

  // ---------------------------------------------------------------------------
  // Rendering
  // ---------------------------------------------------------------------------

  function versionNoticeDismissed () {
    return readString(sessionArea(), VERSION_NOTICE_KEY) === solutionId + '@' + pageVersion
  }

  function dismissVersionNotice () {
    writeString(sessionArea(), VERSION_NOTICE_KEY, solutionId + '@' + pageVersion)
    $$('[data-sol-version-notice]').forEach(function (el) { el.hidden = true })
  }

  function setText (selector, text) {
    $$(selector).forEach(function (el) { el.textContent = text })
  }

  // Same breakpoint as the two-column layout in solutions.css: at or below it
  // the rail collapses into a <details>.
  function isNarrow () {
    try {
      return typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 1280px)').matches
    } catch (e) {
      return false
    }
  }

  // Drafts have no release, so a download could only fail: label the CTA and
  // make it inert rather than send the reader to an error.
  var DRAFT_DOWNLOAD_LABEL = 'Download available at release'

  // Open Ask AI in quiz mode for this step. The drawer bundle may not be loaded
  // yet, so the quiz is also left on window for it to read when it mounts
  // (react/chatModes.js). The nonce gives every new quiz its own thread, and
  // openChatWithQuery sends the first message only to the interface
  // registered for that nonce. __docsChatQuiz and docs-chat:quiz are the
  // pilot's names, kept for a drawer bundle older than this page.
  //
  // The quiz on this page is in one of four states:
  //   idle      not started on this page load
  //   active    running in the drawer under quizNonce
  //   finished  the drawer read the score (docs-chat:mode-complete)
  //   ended     the reader left it (docs-chat:mode-end: Back to Ask AI,
  //             Clear, New chat, another Ask AI entry point)
  // A click while active only opens the drawer, because the reader closed it
  // to read the step and wants the same quiz back. Any other state starts a
  // new quiz. The drawer's own Restart starts one too (docs-chat:mode).
  var quizState = 'idle'
  var quizNonce = null

  function quizRunning () {
    var active = window.__docsChatMode
    return quizState === 'active' && !!active && active.mode === 'quiz' && active.nonce === quizNonce
  }

  // The step as STEP SOURCE text (27-solution-quiz-source.js), or null when
  // that script is missing or reading the page failed. The drawer then quizzes
  // on the title and rule alone.
  function readQuizSource (el) {
    var reader = window.__solutionQuiz
    if (!reader || typeof reader.quizSource !== 'function') return null
    try {
      return reader.quizSource(document, el, window.location)
    } catch (e) {
      return null
    }
  }

  // Signed out, the quiz button reads "Quiz me on this step (sign in)" and
  // opens the sign-in modal; signing in returns to this step. The quiz runs
  // only on the signed-in drawer (react/chatModes.js drawerTier).
  function openQuizSignin () {
    track('solution_quiz_signin', baseProps())
    dispatch('docs-account:open-signin', {
      title: 'Sign in to take the quiz',
      lead: 'Ask AI asks you three short questions about this step and links the part to reread for anything you miss.',
      cta: 'Sign in and take the quiz',
      returnTo: window.location.pathname + window.location.search,
    })
  }

  function startQuiz (el) {
    if (!hasAuthHint()) {
      openQuizSignin()
      return
    }
    if (quizRunning()) {
      if (typeof window.openChatPanel === 'function') window.openChatPanel()
      return
    }
    // Another mode (the production plan on the last step) ends first, so it
    // reports its end and its interface does not unmount without one.
    var active = window.__docsChatMode
    if (active && active.mode !== 'quiz' && typeof window.endChatMode === 'function') window.endChatMode('other_mode')
    var title = attr(el, 'data-quiz-title') || (steps().titles[stepId] || '')
    var read = readQuizSource(el)
    var detail = {
      title: title,
      rule: attr(el, 'data-quiz-rule') || '',
      adapt: attr(el, 'data-quiz-adapt') || '',
      url: window.location.pathname,
      solution: solutionId,
      step: stepId,
      nonce: now(),
      source: read ? read.block : '',
      props: baseProps(),
    }
    // For the drawer's summary once the quiz finishes: Mark step complete
    // writes the mark for this version, and Next step is this page's own
    // next link.
    detail.version = pageVersion || ''
    var next = $('[data-sol-next]')
    if (next) {
      detail.nextUrl = next.getAttribute('href') || ''
      detail.nextTitle = attr(next, 'data-sol-next-title') || ''
    }
    // Same opener as the drawer's quizOpener, which Restart uses.
    detail.firstMessage = 'Quiz me on this step' + (title ? ': ' + title : '') + ' (' + solutionId + '/' + stepId + ').'
    quizState = 'active'
    quizNonce = detail.nonce
    window.__docsChatQuiz = detail
    window.__docsChatMode = Object.assign({ mode: 'quiz' }, detail)
    try { delete window.submitChatQuery } catch (e) { window.submitChatQuery = undefined }
    dispatch('docs-chat:mode', window.__docsChatMode)
    dispatch('docs-chat:quiz', detail)
    track('solution_quiz_start', baseProps({
      source_chars: read ? read.source.chars : 0,
      sections: read ? read.source.sections.length : 0,
      truncated: read ? read.source.truncated : false,
    }))
    if (typeof window.openChatWithQuery === 'function') {
      window.openChatWithQuery(detail.firstMessage, true, { mode: 'quiz', nonce: detail.nonce })
    }
  }

  function onQuizMode (e) {
    var d = (e && e.detail) || {}
    if (d.mode !== 'quiz' || d.step !== stepId || d.solution !== solutionId) return
    quizState = 'active'
    quizNonce = d.nonce
  }

  function onQuizComplete (e) {
    var d = (e && e.detail) || {}
    if (d.mode === 'quiz' && quizState === 'active' && d.nonce === quizNonce) quizState = 'finished'
  }

  function onQuizEnd (e) {
    var d = (e && e.detail) || {}
    if (quizState === 'active' && (!d.mode || d.mode === 'quiz')) quizState = 'ended'
  }

  // Authors mark the words that offer the download in running text, for
  // example [.solution-download]#download the complete example#, which
  // Asciidoctor renders as <span class="solution-download">. Each becomes a
  // link to the same gated bundle download as the rail, so the offer sits
  // where the step makes it and no page carries a URL. The words stay plain
  // text when there is nothing to download, and inert (with a title saying
  // why) for a draft, because replacing them would break the sentence.
  function upgradeInlineDownloads () {
    if (downloadPolicy === 'none') return
    $$('.solution-download').forEach(function (span) {
      if (!span.parentNode || span.tagName === 'A') return
      var link = document.createElement('a')
      link.className = 'sol-inline-download'
      link.setAttribute('data-sol-download-inline', '')
      link.setAttribute('rel', 'nofollow')
      // Move the nodes, not the text, so inline markup inside the words stays.
      if (span.firstChild) {
        while (span.firstChild) link.appendChild(span.firstChild)
      } else {
        link.textContent = span.textContent
      }
      if (isDraft) {
        link.setAttribute('aria-disabled', 'true')
        link.setAttribute('title', DRAFT_DOWNLOAD_LABEL)
        link.className += ' is-disabled'
      } else {
        link.setAttribute('href', DOWNLOAD_ENDPOINT + '?solution=' + encodeURIComponent(solutionId || '') +
          '&version=' + encodeURIComponent(pageVersion || '') +
          '&return=' + encodeURIComponent(window.location.pathname))
        link.addEventListener('click', function (e) {
          if (downloadPolicy === 'authenticated' && !hasAuthHint()) {
            if (e && e.preventDefault) e.preventDefault()
            openSignin('download')
            return
          }
          track('solution_download', baseProps({ kind: 'bundle', source: 'click', placement: 'inline' }))
        })
      }
      span.parentNode.replaceChild(link, span)
    })
  }

  function disableDraftDownloads () {
    if (!isDraft) return
    // The asset name describes a file that does not exist yet.
    $$('.sol-download-asset').forEach(function (el) { el.hidden = true })
    $$('[data-sol-download]').forEach(function (el) {
      if (el.getAttribute('aria-disabled') === 'true') return
      el.removeAttribute('href')
      el.setAttribute('aria-disabled', 'true')
      if (el.classList) el.classList.add('is-disabled')
      var label = $('[data-sol-download-label]', el)
      if (label) label.textContent = DRAFT_DOWNLOAD_LABEL
      else el.textContent = DRAFT_DOWNLOAD_LABEL
    })
  }

  function render () {
    if (!isSolutionPage) return
    var record = getRecord(solutionId)
    var ids = steps().ids
    var urls = steps().urls
    var total = ids.length
    var done = countDone(record, ids)
    var finished = !!(record && total && done === total)
    var signedIn = hasAuthHint()
    var available = authAvailable()

    setText('[data-sol-progress-count]', done + ' of ' + total)
    $$('[data-sol-progress-fill]').forEach(function (el) {
      el.style.width = (total ? Math.round((done / total) * 100) : 0) + '%'
    })
    $$('[data-sol-progress-bar]').forEach(function (el) {
      el.setAttribute('aria-valuenow', String(done))
      el.setAttribute('aria-valuetext', done + ' of ' + total + ' steps complete')
    })
    // Same words as the landing page's progress cards: opening a
    // step creates the record (setCurrent), so a record with nothing done is
    // "Started", not "In progress".
    setText('[data-sol-progress-state]', !record ? 'Not started' : finished ? 'Completed' : done ? 'In progress' : 'Started')

    // Step ticks (overview list, rail list) and the current marker.
    $$('[data-sol-step-id]').forEach(function (el) {
      var id = attr(el, 'data-sol-step-id')
      var complete = isDone(record, id)
      var current = !!record && record.currentStep === id && !finished
      if (el.classList) {
        el.classList[complete ? 'add' : 'remove']('is-complete')
        el.classList[current ? 'add' : 'remove']('is-current')
      }
      // The visible "Last opened" label is part of the link text, so the
      // hidden status only carries completion: saying both would read twice.
      var resume = $('[data-sol-step-resume]', el)
      if (resume) resume.hidden = !current
      var status = $('[data-sol-step-status]', el)
      if (status) status.textContent = complete ? '(completed)' : ''
    })
    // Sidebar nav items: match on step id, falling back to url.
    $$('[data-sol-nav-url], [data-sol-nav-step]').forEach(function (el) {
      var navId = attr(el, 'data-sol-nav-step')
      var url = attr(el, 'data-sol-nav-url')
      var complete = false
      if (record) {
        if (navId && isDone(record, navId)) complete = true
        if (!complete && url) {
          for (var i = 0; i < ids.length; i++) {
            if (urls[ids[i]] === url && isDone(record, ids[i])) {
              complete = true
              break
            }
          }
        }
      }
      if (el.classList) el.classList[complete ? 'add' : 'remove']('is-complete')
      // The tick is visual only; this is its text, read with the link name.
      var navStatus = $('[data-sol-nav-step-status]', el)
      if (navStatus) navStatus.textContent = complete ? '(completed)' : ''
    })

    // Hero CTA: Continue at the first step not done yet (not the step the
    // reader last had open, which is usually the one they just finished), or
    // Start again once everything is done.
    // Every copy: the hero's and the one closing the overview.
    var starts = $$('[data-sol-start]')
    if (starts.length) {
      var next = record && !finished ? firstIncomplete(record, ids) : null
      // Nothing marked yet: Start at step 1. The step last opened is not where
      // the reader got to: search, a recommendation, a shared link or the
      // rail's Take this to production all open a later step directly. It is
      // offered as a link in the progress line instead (heroProgress below).
      var lastOpened = record && !finished && !done && record.currentStep && urls[record.currentStep] &&
        record.currentStep !== ids[0]
        ? record.currentStep
        : null
      var startHref = next && urls[next] ? urls[next]
        : record && finished && ids.length && urls[ids[0]] ? urls[ids[0]] : null
      var startLabel = next && urls[next] ? (done ? 'Continue' : 'Start') : startHref ? 'Start again' : null
      // The closing copy names the step it opens, so it follows the href.
      var startIndex = startHref ? ids.indexOf(next && urls[next] ? next : ids[0]) : -1
      starts.forEach(function (start) {
        if (!startHref) return
        start.setAttribute('href', startHref)
        var label = $('[data-sol-start-label]', start)
        if (label) label.textContent = startLabel
        var stepName = start.parentNode && $('.sol-overview-next-step', start.parentNode)
        var stepTitle = startIndex >= 0 ? steps().titles[ids[startIndex]] : ''
        if (stepName && stepTitle) stepName.textContent = 'Step ' + (startIndex + 1) + ': ' + stepTitle
      })
      var heroProgress = $('[data-sol-hero-progress]')
      if (heroProgress) {
        var openedTitle = lastOpened ? steps().titles[lastOpened] : ''
        heroProgress.hidden = !record || (!done && !openedTitle)
        heroProgress.textContent = record && done
          ? done + ' of ' + total + ' steps done'
          : openedTitle ? 'Last opened: ' : ''
        if (record && !done && openedTitle) {
          var openedLink = document.createElement('a')
          openedLink.className = 'sol-hero-progress-link'
          openedLink.setAttribute('href', urls[lastOpened])
          openedLink.textContent = openedTitle
          heroProgress.appendChild(openedLink)
        }
      }
    }

    // Step page controls. The button sits both in the rail card and in the
    // action row under the article (CSS shows whichever fits), so every copy
    // has to agree, and so does every header chip.
    if (stepId) {
      var isStepDone = isDone(record, stepId)
      // A plain action button whose name is what a click does: once the step
      // is done it offers to undo that, so it never offers to complete a step
      // that is complete. (It used to keep "Mark step complete" with
      // aria-pressed carrying the state, which read as an offer to do it
      // again.) The last step's copy is the primary action until the step is
      // done, then steps back to a ghost button: undo is never the main action.
      $$('[data-sol-complete]').forEach(function (button) {
        button.removeAttribute('aria-pressed')
        var completeLabel = $('[data-sol-complete-label]', button)
        if (completeLabel) completeLabel.textContent = isStepDone ? 'Mark step not complete' : 'Mark step complete'
        if (button.hasAttribute('data-sol-complete-primary')) {
          button.classList[isStepDone ? 'remove' : 'add']('sol-btn--primary')
          button.classList[isStepDone ? 'add' : 'remove']('sol-btn--ghost')
        }
      })
      $$('[data-sol-step-header-status]').forEach(function (el) { el.hidden = !isStepDone })
      // Complete and continue has done its job once the step is done; Next
      // then becomes the primary action.
      $$('[data-sol-complete-continue]').forEach(function (el) { el.hidden = isStepDone })
      $$('[data-sol-next]').forEach(function (el) { el.classList[isStepDone ? 'add' : 'remove']('sol-btn--primary') })
    }

    // Done panel. The rail copy collapses with the rail on narrow screens, so
    // the action row carries its own copy, shown only there.
    var narrow = isNarrow()
    $$('[data-sol-done]').forEach(function (el) {
      el.hidden = !finished || (el.hasAttribute('data-sol-done-inline') && !narrow)
    })

    // Quiz: only when the drawer has a quiz integration to run on.
    // chat-panel.hbs sets KAPA_QUIZ_INTEGRATION_ID only when the page has not,
    // so a page that sets it to '' switches the quiz off without a UI release.
    // Signed out it says it needs a sign-in, and a click opens the sign-in
    // modal (openQuizSignin); with nowhere to sign in it stays hidden.
    $$('[data-sol-quiz]').forEach(function (el) {
      el.hidden = !window.KAPA_QUIZ_INTEGRATION_ID || (!signedIn && !authAvailable())
      var label = $('[data-sol-quiz-label]', el)
      if (label) label.textContent = signedIn ? 'Quiz me on this step' : 'Quiz me on this step (sign in)'
    })

    // Gate + download visibility.
    $$('[data-sol-gate]').forEach(function (el) {
      el.hidden = signedIn
      var text = $('[data-sol-gate-text]', el)
      var button = $('[data-sol-signin]', el)
      if (!available) {
        if (text) text.textContent = 'Progress is saved on this device.'
        if (button) button.hidden = true
      } else {
        // A draft has no release to download, so the gate offers only what
        // signing in does for it: progress on every device.
        if (text) {
          text.textContent = isDraft
            ? 'Sign in to keep your progress across devices.'
            : 'Sign in to save progress and download the complete example.'
        }
        if (button) {
          button.hidden = false
          button.setAttribute('data-intent', isDraft ? 'save' : 'download')
        }
      }
    })
    $$('[data-sol-download][data-requires-auth]').forEach(function (el) { el.hidden = !available })
    $$('[data-sol-download-panel]').forEach(function (el) {
      var authOnly = !!$('[data-sol-download][data-requires-auth]', el)
      el.hidden = authOnly && !available
    })
    // Like the gated download: only where signing in is possible, and not for
    // a draft, which has nothing to run.
    $$('[data-sol-download-run]').forEach(function (el) { el.hidden = !available || isDraft })
    disableDraftDownloads()
    // Signed in, progress syncs on its own, so Save is only there to retry
    // a sync that failed. Anonymous, it is the way to start syncing.
    // The rail card's gated download carries its own sign-in line, so its
    // Save button would ask for the same sign-in a second time.
    var cardGate = !!$('[data-sol-gate]')
    $$('[data-sol-save]').forEach(function (el) {
      var gated = !signedIn && cardGate && el.hasAttribute('data-sol-save-card')
      el.hidden = !available || (signedIn && !syncError) || gated
      var saveLabel = $('[data-sol-save-label]', el)
      if (saveLabel) saveLabel.textContent = signedIn ? 'Retry sync' : 'Sign in to sync'
    })
    // Only claim "saved" when the last write actually landed.
    if (!signedIn) {
      var unsaved = !!record && lastWriteOk === false
      setSyncState(!record ? '' : unsaved ? 'Not saved: this browser is blocking site storage' : 'Saved on this device', unsaved)
    }
    // Snippet controls appear and disappear with the bundle CTA above.
    decorateFileBlocks()

    // Version-changed notice.
    var mismatch = !!(record && record.solutionVersion && pageVersion && record.solutionVersion !== pageVersion)
    var showNotice = mismatch && !versionNoticeDismissed()
    $$('[data-sol-version-notice]').forEach(function (el) {
      el.hidden = !showNotice
    })
    // The notice is in the collapsible rail tools; open them so it is seen.
    // __solApplied keeps this from being stored as the reader's choice.
    if (showNotice) {
      $$('[data-sol-rail-tools]').forEach(function (el) {
        if (!el.open) { el.open = true; el.__solApplied = true }
      })
    }
  }

  // ---------------------------------------------------------------------------
  // Start again: a real reset, confirmed in the page
  // ---------------------------------------------------------------------------

  // Every done step becomes { done: false, at: now }. That is an ordinary edit
  // under the per-step merge, so the reset reaches the account and every other
  // device instead of being undone by the next sync.
  function resetProgress (id) {
    id = id || solutionId
    var record = rawRecord(id)
    if (!record) return null
    var t = now()
    for (var step in record.steps) {
      if (!Object.prototype.hasOwnProperty.call(record.steps, step) || !record.steps[step].done) continue
      var at = editTime(record, step)
      record.steps[step] = { done: false, at: at }
      if (at > t) t = at
    }
    record.completedAt = null
    record.currentStep = null
    record.updatedAt = t
    setRecord(id, record)
    markDirty()
    scheduleSync()
    track('solution_reset', baseProps())
    render()
    return getRecord(id)
  }

  var resetConfirm = null
  // The Start copy that opened the confirm, so focus returns to it.
  var resetConfirmFor = null

  function closeResetConfirm (focusStart) {
    if (!resetConfirm) return
    if (resetConfirm.parentNode) resetConfirm.parentNode.removeChild(resetConfirm)
    resetConfirm = null
    var start = resetConfirmFor || $('[data-sol-start]')
    resetConfirmFor = null
    if (focusStart && start && start.focus) start.focus()
  }

  // No window.confirm: an inline group next to the button, with the two
  // choices as real buttons.
  function openResetConfirm (start) {
    if (resetConfirm || !document.createElement || !start.parentNode) return
    resetConfirmFor = start
    var ids = steps().ids
    var box = document.createElement('div')
    box.className = 'sol-reset-confirm'
    box.setAttribute('role', 'group')
    box.setAttribute('aria-label', 'Start again')
    box.setAttribute('data-sol-reset-confirm', '')
    var text = document.createElement('p')
    text.className = 'sol-reset-confirm-text'
    text.textContent = 'Clear your progress on all ' + ids.length + ' steps and start again from step 1?'
    var yes = document.createElement('button')
    yes.setAttribute('type', 'button')
    yes.className = 'sol-btn sol-btn--primary sol-btn--sm'
    yes.setAttribute('data-sol-reset-yes', '')
    yes.textContent = 'Clear progress'
    var no = document.createElement('button')
    no.setAttribute('type', 'button')
    no.className = 'sol-btn sol-btn--ghost sol-btn--sm'
    no.setAttribute('data-sol-reset-no', '')
    no.textContent = 'Keep my progress'
    box.appendChild(text)
    box.appendChild(yes)
    box.appendChild(no)
    yes.addEventListener('click', function () {
      var first = steps().urls[ids[0]]
      resetProgress(solutionId)
      closeResetConfirm(false)
      if (first) {
        try { window.location.assign(first) } catch (e) { /* ignore */ }
      }
    })
    no.addEventListener('click', function () { closeResetConfirm(true) })
    box.addEventListener('keydown', function (e) {
      if (e && e.key === 'Escape') closeResetConfirm(true)
    })
    start.parentNode.appendChild(box)
    resetConfirm = box
    if (yes.focus) yes.focus()
  }

  // ---------------------------------------------------------------------------
  // Recommendation debug + impressions (all pages)
  // ---------------------------------------------------------------------------

  function revealRecReasons () {
    var debug = false
    try { debug = readString(localArea(), DEBUG_RECS_KEY) === '1' } catch (e) { /* ignore */ }
    if (!debug) {
      try { debug = new URLSearchParams(window.location.search).get('debug') === 'recs' } catch (e) { /* ignore */ }
    }
    if (!debug) return
    $$('[data-sol-rec-why]').forEach(function (el) { el.hidden = false })
  }

  function observeImpressions () {
    var targets = []
    $$('[data-sol-card]').forEach(function (el, i) {
      targets.push({ el: el, name: 'solution_card_impression', props: { solution_id: attr(el, 'data-solution-id'), position: i + 1 } })
    })
    // Both recommendation placements: the cards after the article
    // (data-placement="article") and the compact rail list under On this page
    // (data-placement="rail"). `placement` is what makes them comparable.
    $$('[data-sol-rec]').forEach(function (el, i) {
      var recProps = function () {
        return {
          solution_id: attr(el, 'data-solution-id'),
          provenance: attr(el, 'data-provenance'),
          position: Number(attr(el, 'data-position')) || i + 1,
          placement: attr(el, 'data-placement'),
          component: component,
        }
      }
      targets.push({ el: el, name: 'product_doc_solution_rec_impression', props: recProps() })
      el.addEventListener('click', function () {
        track('product_doc_solution_rec_click', recProps())
      })
    })
    $$('[data-sol-gate]').forEach(function (el) {
      targets.push({ el: el, name: 'solution_login_cta_impression', props: baseProps({ intent: 'download' }) })
    })
    if (!targets.length) return
    if (typeof IntersectionObserver !== 'function') {
      targets.forEach(function (t) { track(t.name, t.props) })
      return
    }
    var byEl = []
    var observer = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) {
        if (!entry.isIntersecting) return
        for (var i = 0; i < byEl.length; i++) {
          if (byEl[i].el === entry.target && !byEl[i].seen) {
            byEl[i].seen = true
            if (!byEl[i].el.hidden) track(byEl[i].name, byEl[i].props)
            observer.unobserve(entry.target)
          }
        }
      })
    }, { threshold: 0.5 })
    targets.forEach(function (t) {
      byEl.push(t)
      observer.observe(t.el)
    })
  }

  // ---------------------------------------------------------------------------
  // "Build it in practice" in the rail (solution-recommendations-rail.hbs) is
  // rendered inside aside.toc.sidebar, which main.css hides below 1024px,
  // where 02-on-this-page.js instead shows a cloned aside.toc.embedded in the
  // article. Move the block there so it is not lost on narrow screens, and
  // move it back (to its original position) above the breakpoint.
  // ---------------------------------------------------------------------------

  function placeRailRecs () {
    var recs = $('[data-sol-rail-recs]')
    var embedded = $('aside.toc.embedded')
    if (!recs || !embedded || typeof window.matchMedia !== 'function') return
    var home = recs.parentNode
    var anchor = recs.nextSibling
    var mq = window.matchMedia('(max-width: 1024px)')
    var apply = function () {
      var target = mq.matches ? embedded : home
      if (recs.parentNode === target) return
      if (target === home && anchor && anchor.parentNode === home) home.insertBefore(recs, anchor)
      else target.appendChild(recs)
    }
    apply()
    if (typeof mq.addEventListener === 'function') mq.addEventListener('change', apply)
    else if (typeof mq.addListener === 'function') mq.addListener(apply)
  }

  // ---------------------------------------------------------------------------
  // Rail <details>: collapsed on narrow screens, always open otherwise.
  // ---------------------------------------------------------------------------

  function manageDetails (selector) {
    var els = $$(selector)
    if (!els.length || typeof window.matchMedia !== 'function') return
    // Same breakpoint as the two-column layout in solutions.css.
    var mq = window.matchMedia('(max-width: 1280px)')
    var apply = function () {
      els.forEach(function (el) {
        if (mq.matches) {
          // On the overview the rail holds the finish message and the
          // download offer, and there is no action row to repeat them: open
          // it for a reader who is done. Step pages repeat the done block in
          // the action row instead, so their rail stays collapsed.
          if (!el.__solToggled) el.open = isOverview && overviewFinished()
        } else {
          el.open = true
        }
      })
      render()
    }
    els.forEach(function (el) {
      el.addEventListener('toggle', function () { if (mq.matches) el.__solToggled = true })
    })
    apply()
    if (typeof mq.addEventListener === 'function') mq.addEventListener('change', apply)
    else if (typeof mq.addListener === 'function') mq.addListener(apply)
  }

  // The rail's tools <details> (solution-rail-tools.hbs): from 1281px it
  // starts collapsed so On this page stays in view, and opens for a reader
  // who opened it before (remembered in this browser) or, on an overview,
  // finished the solution, where it holds the download offer. Below that the
  // rail <details> does the collapsing, so the tools are always open inside it.
  var RAIL_TOOLS_KEY = 'docs-solutions-rail-tools-open'

  function manageRailTools () {
    var els = $$('[data-sol-rail-tools]')
    if (!els.length || typeof window.matchMedia !== 'function') return
    var mq = window.matchMedia('(max-width: 1280px)')
    var apply = function () {
      els.forEach(function (el) {
        el.open = mq.matches || readJSON(localArea(), RAIL_TOOLS_KEY) === true ||
          (isOverview && overviewFinished())
        el.__solApplied = el.open
      })
    }
    els.forEach(function (el) {
      el.addEventListener('toggle', function () {
        // toggle fires asynchronously for apply's own changes too; only a
        // wide-screen state that differs from the last one set is the reader's.
        if (mq.matches || el.open === el.__solApplied) return
        el.__solApplied = el.open
        writeJSON(localArea(), RAIL_TOOLS_KEY, el.open)
      })
    })
    apply()
    if (typeof mq.addEventListener === 'function') mq.addEventListener('change', apply)
    else if (typeof mq.addListener === 'function') mq.addListener(apply)
  }

  function overviewFinished () {
    var ids = steps().ids
    return allDone(loadStore().solutions[solutionId] || null, ids)
  }

  // ---------------------------------------------------------------------------
  // Snippet file downloads
  // ---------------------------------------------------------------------------

  // Arrow into a tray, matching the stroke weight of the toolbox copy icon.
  var DOWNLOAD_ICON =
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ' +
    'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false" ' +
    'class="sol-file-download-icon">' +
    '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/>' +
    '<line x1="12" y1="15" x2="12" y2="3"/></svg>'

  function fileDownloadsGated () {
    return downloadPolicy !== 'public'
  }

  // Present only where the bundle CTA is present: never for 'none', always for
  // 'public', and for 'authenticated' only while signing in is actually
  // possible (authAvailable is what hides the CTA in render). A control a
  // reader cannot complete is worse than no control.
  function fileDownloadsAvailable () {
    if (downloadPolicy === 'none' || isDraft) return false
    if (!fileDownloadsGated()) return true
    return authAvailable()
  }

  function removeFileControls () {
    $$('[data-sol-file-download]').forEach(function (el) {
      if (el.parentNode) el.parentNode.removeChild(el)
    })
  }

  // 06-copy-to-clipboard.js builds the toolbox for every block it can copy, so
  // one is normally already there; a block it skipped still gets a control.
  function toolboxFor (block) {
    var toolbox = $('.source-toolbox', block)
    if (toolbox) return toolbox
    var content = $('.content', block)
    if (!content || !document.createElement) return null
    toolbox = document.createElement('div')
    toolbox.className = 'source-toolbox'
    content.appendChild(toolbox)
    return toolbox
  }

  // Only blocks the extension traced back to an include::example$ carry
  // data-solution-file. A shell command is not a file, so command blocks have
  // no annotation and get no control.
  function decorateFileBlocks () {
    if (!isSolutionPage || !fileDownloadsAvailable()) {
      removeFileControls()
      return
    }
    $$('.listingblock[data-solution-file]').forEach(function (block) {
      var filePath = attr(block, 'data-solution-file')
      // steps/<id>/ holds each step's commands.sh and captured output: the
      // single source the page includes from, not a file of the solution.
      if (!filePath || /^steps\//.test(filePath)) return
      var toolbox = toolboxFor(block)
      if (!toolbox || $('[data-sol-file-download]', toolbox)) return
      var button = document.createElement('button')
      button.className = 'sol-file-download'
      button.setAttribute('type', 'button')
      button.setAttribute('data-sol-file-download', filePath)
      button.setAttribute('data-analytics', 'solution_download')
      // The visible label is short because the toolbox is narrow; the file is
      // named for screen readers and on hover. A block that showed only a
      // tagged region says so: what downloads is the whole file, under the
      // repo's own filename, and a reader looking at a ten-line excerpt should
      // not have to guess that.
      var label = attr(block, 'data-solution-tag')
        ? 'Download the full file ' + filePath
        : 'Download ' + filePath
      button.setAttribute('aria-label', label)
      button.setAttribute('title', label)
      button.innerHTML = DOWNLOAD_ICON + '<span class="sol-file-download-label">Download</span>'
      toolbox.appendChild(button)
      button.addEventListener('click', function (e) { requestFileDownload(e, filePath) })
    })
  }

  // One file, from a code block's control or the rail's file list: the same
  // gate, the same URL, the same return trip after sign-in.
  function requestFileDownload (e, filePath, placement) {
    if (e && e.preventDefault) e.preventDefault()
    if (!filePath || isDraft || downloadPolicy === 'none') return
    if (fileDownloadsGated() && !hasAuthHint()) {
      openSignin('download', filePath)
      return
    }
    var props = { source: 'click', kind: 'file', path: filePath }
    if (placement) props.placement = placement
    track('solution_download', baseProps(props))
    startDownload(fileDownloadUrl(filePath, pageVersion))
  }

  // The Files for this step links decorateFileList makes. Each href is built
  // with fileDownloadUrl, the code-block control's URL builder, so the two
  // can never point at different URLs. A draft entry has no href.
  function wireFileLinks () {
    $$('[data-sol-file-link]').forEach(function (el) {
      var filePath = attr(el, 'data-sol-file-link')
      if (!isDraft && filePath && el.hasAttribute('href')) el.setAttribute('href', fileDownloadUrl(filePath, pageVersion))
      el.addEventListener('click', function (e) {
        if (isDraft || !filePath) {
          if (e && e.preventDefault) e.preventDefault()
          return
        }
        requestFileDownload(e, filePath, attr(el, 'data-sol-placement') || 'step')
      })
    })
  }

  // == Files for this step: each bullet names a file the page shows in full,
  // or a generated one. A name that is in the solution's download allowlist
  // (record.files, which layouts/solution-step.hbs writes to the body as
  // data-solution-files) is wrapped in a gated download link with the tray
  // icon after it, so the list that sits next to the code can download it
  // too. A generated file is not served and stays plain text. Present only
  // where the bundle CTA is present, for the reason decorateFileBlocks gives;
  // a draft keeps the names and loses the link. wireFileLinks binds the
  // clicks, so this runs first.
  function decorateFileList () {
    if (!isSolutionPage || !isStep) return
    if (downloadPolicy === 'none') return
    if (fileDownloadsGated() && !authAvailable()) return
    var allow = {}
    var files = []
    try { files = JSON.parse(attr(body, 'data-solution-files') || '[]') } catch (e) { files = [] }
    ;(Array.isArray(files) ? files : []).forEach(function (p) {
      if (typeof p === 'string' && p) allow[p] = true
    })
    var heading = null
    $$('h2').forEach(function (h) {
      if (!heading && String(h.textContent || '').trim() === 'Files for this step') heading = h
    })
    if (!heading || !heading.parentNode) return
    $$('li', heading.parentNode).forEach(function (li) {
      var code = $('code', li)
      if (!code || !code.parentNode) return
      // Only a path that opens the bullet; a command in a trailing
      // "generated by `make proto`" is not a file.
      var first = code.parentNode.firstElementChild || code.parentNode.firstChild
      if (first !== code) return
      var filePath = String(code.textContent || '').trim()
      if (!allow[filePath] || $('[data-sol-file-link]', li)) return
      var a = document.createElement('a')
      a.className = 'sol-step-file-link'
      a.setAttribute('data-sol-file-link', filePath)
      a.setAttribute('data-sol-placement', 'step')
      a.setAttribute('data-analytics', 'solution_download')
      a.setAttribute('rel', 'nofollow')
      if (isDraft) {
        a.setAttribute('aria-disabled', 'true')
        a.setAttribute('title', filePath + ': ' + DRAFT_DOWNLOAD_LABEL)
        a.className += ' is-disabled'
      } else {
        a.setAttribute('href', fileDownloadUrl(filePath, pageVersion))
        a.setAttribute('aria-label', 'Download ' + filePath)
        a.setAttribute('title', 'Download ' + filePath)
        if (fileDownloadsGated()) a.setAttribute('data-requires-auth', '')
      }
      code.parentNode.insertBefore(a, code)
      a.appendChild(code)
      var icon = document.createElement('span')
      icon.className = 'sol-step-file-icon'
      icon.setAttribute('aria-hidden', 'true')
      icon.innerHTML = DOWNLOAD_ICON
      a.appendChild(icon)
    })
  }

  // ---------------------------------------------------------------------------
  // Wire up
  // ---------------------------------------------------------------------------

  window.docsSolutions = {
    getState: getState,
    getRecord: getRecord,
    markComplete: markComplete,
    unmarkComplete: unmarkComplete,
    setCurrent: setCurrent,
    save: save,
    merge: mergeStores,
    mergeRecord: mergeRecord,
    track: track,
    hasAuthHint: hasAuthHint,
    // For the Take this to production card (33-solution-productionize.js),
    // so its events carry the same props and it reads sign-in the same way.
    baseProps: baseProps,
    signedIn: hasAuthHint,
    manageDetails: manageDetails,
    placeRailRecs: placeRailRecs,
    decorateFileBlocks: decorateFileBlocks,
    reset: resetProgress,
    // Preferences (34-solution-platform.js).
    getPrefs: getPrefs,
    setPref: setPref,
  }

  // Another tab wrote the store: merge its copy into ours (never just adopt
  // it: this tab may hold changes its own write could not store) and redraw.
  function onStorage (e) {
    if (e && e.key !== STORE_KEY && e.key !== null && e.key !== undefined) return
    localRev++
    memoryStore = mergeStores(readDisk(), memoryStore || emptyStore())
    dispatch('docs-solutions:change', { store: getState() })
    render()
  }

  // Restored from the back-forward cache: everything in memory is from before
  // the reader left. Drop it, re-check the sign-in state, and redraw.
  function onPageShow (e) {
    if (!e || !e.persisted) return
    memoryStore = null
    closeResetConfirm(false)
    syncOnLoad()
    if (isSolutionPage && isStep && stepId) setCurrent(solutionId, stepId, pageVersion)
    render()
  }

  syncOnLoad()
  revealRecReasons()
  if (typeof window.addEventListener === 'function') {
    window.addEventListener('storage', onStorage)
    window.addEventListener('pageshow', onPageShow)
  }

  if (isSolutionPage) {
    upgradeInlineDownloads()
    if (isStep && stepId) {
      setCurrent(solutionId, stepId, pageVersion)
      track('solution_step_view', baseProps({ step_index: Number(attr(body, 'data-step-index')) || null }))
    }

    $$('[data-sol-complete]').forEach(function (el) {
      el.addEventListener('click', function () {
        if (isDone(rawRecord(solutionId), stepId)) unmarkComplete(solutionId, stepId)
        else markComplete(solutionId, stepId, pageVersion)
      })
    })
    // A link, so the browser navigates as usual (new tab, keyboard, no JS);
    // the mark is written to storage first and syncs from the next page if
    // this one unloads before its PUT goes out.
    $$('[data-sol-complete-continue]').forEach(function (el) {
      el.addEventListener('click', function () {
        if (!isDone(rawRecord(solutionId), stepId)) markComplete(solutionId, stepId, pageVersion)
      })
    })
    $$('[data-sol-save]').forEach(function (el) {
      el.addEventListener('click', function () { save() })
    })
    $$('[data-sol-signin]').forEach(function (el) {
      el.addEventListener('click', function () { openSignin(attr(el, 'data-intent') || 'download') })
    })
    $$('[data-sol-quiz]').forEach(function (el) {
      el.addEventListener('click', function () { startQuiz(el) })
    })
    if ($('[data-sol-quiz]')) {
      window.addEventListener('docs-chat:mode', onQuizMode)
      window.addEventListener('docs-chat:mode-complete', onQuizComplete)
      window.addEventListener('docs-chat:mode-end', onQuizEnd)
    }
    $$('[data-sol-download]').forEach(function (el) {
      el.addEventListener('click', function (e) {
        if (isDraft) {
          if (e && e.preventDefault) e.preventDefault()
          return
        }
        if (el.hasAttribute('data-requires-auth') && !hasAuthHint()) {
          e.preventDefault()
          openSignin('download')
          return
        }
        track('solution_download', baseProps({ source: 'click', kind: 'bundle' }))
      })
    })
    $$('[data-sol-download-run-button]').forEach(function (el) {
      el.addEventListener('click', function () { onRunClick(el) })
    })
    decorateFileList()
    wireFileLinks()
    $$('[data-sol-version-dismiss]').forEach(function (el) {
      el.addEventListener('click', dismissVersionNotice)
    })
    $$('[data-sol-start]').forEach(function (el) {
      el.addEventListener('click', function (e) {
        // Finished: "Start again" asks first, then really clears the steps.
        if (allDone(rawRecord(solutionId), steps().ids)) {
          if (e && e.preventDefault) e.preventDefault()
          openResetConfirm(el)
          return
        }
        track('solution_start_click', baseProps())
      })
    })

    // An overview has no setCurrent on load, so recompute completedAt here.
    if (isOverview) {
      var loaded = rawRecord(solutionId)
      if (stampCompletion(loaded, steps().ids)) {
        loaded.updatedAt = now()
        setRecord(solutionId, loaded)
        markDirty()
        scheduleSync()
      }
    }
    manageDetails('[data-sol-rail]')
    manageRailTools()
    render()
    handleDownloadError()
    handleIntent()
    // 26-docs-account.js may learn auth availability after us.
    window.addEventListener('kapa-session', render)
  }

  placeRailRecs()
  observeImpressions()
})()
