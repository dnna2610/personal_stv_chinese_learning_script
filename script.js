// ==UserScript==
// @name         STV Chinese Learning Companion
// @namespace    http://tampermonkey.net/
// @version      2.24
// @description  Learn Chinese while reading: all learned phrases + N new (longest-first) kept phrases, pinyin/Hán-Việt/audio tooltips, download chapter as markdown
// @author       You
// @match        https://sangtacviet.com/truyen/*/*
// @match        https://sangtacviet.vip/truyen/*/*
// @match        https://sangtacviet.vn/truyen/*/*
// @require      https://cdn.jsdelivr.net/npm/pinyin@4.0.0/lib/umd/pinyin.min.js
// @run-at       document-start
// @grant        none
// ==/UserScript==

(function() {
    'use strict';

    // =====================================================================
    // Diagnostics shown in the panel's debug row. CLOBBER PROBE: the count
    // of $X=X entries the story key held when we arrived this load, i.e.
    // what the SITE preserved from our last write — if our last-write
    // count > this, the site clobbered us.
    // =====================================================================
    const DBG = { storyKeyAtStart: null, selfCountAtStart: null, selfCountAfterWrite: null, lastWriteCount: null, syncSkipped: null, errors: [] };

    /**
     * Surface a caught failure to the user. There is no console on iOS, so
     * every error goes to a toast AND the panel's debug row — a silent
     * failure here looks like "the button does nothing".
     */
    function reportError(context, e) {
        const detail = e && e.name ? `${e.name}: ${e.message || ''}` : String(e);
        const msg = `${context} — ${detail}`;
        DBG.errors.push(msg);
        if (DBG.errors.length > 5) DBG.errors.shift();
        console.error('STV-Learn:', context, e);
        try { showNotification(msg, 'error'); } catch (e2) { /* no DOM yet */ }
        try { if (panelEl) updateDebugRow(); } catch (e2) { /* panel not built */ }
    }

    // =====================================================================
    // Learning DB
    //
    // Master vocabulary store, independent of the site's per-story name
    // storages. The story storage is treated as a render target: a budgeted
    // subset of phrases (present in the current chapter) is materialized
    // into it as $X=X entries after the chapter renders, then the chapter
    // is re-rendered through the site's own pipeline (excute) so the set
    // shows immediately. Writes only ever happen AFTER the site's initial
    // render, so they cannot race the site's late content load on mobile.
    //
    // Shape:
    // {
    //   version: 1,
    //   settings: { budget: 15, autoApply: true, disabledStories: [] },
    //   phrases: {
    //     "修炼": { added: "2026-06-11", status: "learning"|"known",
    //               exposures: 0, lapses: 0, lastSeen: "2026-06-11"|null,
    //               hv: "tu luyện", meaning: "", manual: true? }
    //   }
    // }
    // `manual` marks phrases the user typed in explicitly (vs. Scan/import)
    // so they outrank the never-seen backlog when filling the budget.
    // hv (Hán-Việt reading) is harvested from the site's <i h="..."> the
    // first time a phrase is seen. The legacy `meaning` field is unused —
    // meanings now come from CC-CEDICT (IndexedDB), since the site's v
    // attribute is unreliable vietphrase MT.
    //
    // STORAGE: the DB lives in IndexedDB (like the dictionary), NOT in
    // localStorage — the site fills the ~5MB localStorage quota on iOS and
    // a several-hundred-KB DB rewrite there fails with QuotaExceededError.
    // A copy is kept in memory (dbMem) so all reads stay synchronous; saves
    // write through to IndexedDB asynchronously. An old localStorage copy
    // is migrated once and then deleted to reclaim quota headroom for the
    // site's own keys. localStorage remains as fallback if IndexedDB is
    // unavailable.
    // =====================================================================

    const DB_KEY = 'STV_LEARN_DB';
    const GLOBAL_KEY = 'CHINESE_CHARACTERS';
    const DEFAULT_BUDGET = 15;
    // Exposures counted at most this many times per phrase per chapter,
    // so one chapter spamming a phrase doesn't fake mastery.
    const MAX_EXPOSURES_PER_CHAPTER = 3;
    // Suggest promoting to "known" at this exposure count (manual confirm).
    const PROMOTE_SUGGEST_AT = 30;

    function todayStr() {
        return new Date().toISOString().slice(0, 10);
    }

    let dbMem = null;          // in-memory DB — single source of truth
    let learnIdbBroken = false; // IndexedDB failed → localStorage fallback
    // True once the authoritative DB is loaded. Storage writes that depend
    // on DB content (auto/manual apply, scan) must wait for this — running
    // them against the empty bootstrap DB would strip the story's $X=X set.
    let dbReady = false;

    const LEARN_IDB = 'STV_LEARN_IDB';
    const LEARN_STORE = 'kv';
    let learnIdbPromise = null;

    function openLearnIdb() {
        if (learnIdbPromise) return learnIdbPromise;
        learnIdbPromise = new Promise((resolve, reject) => {
            let req;
            try {
                req = indexedDB.open(LEARN_IDB, 1);
            } catch (e) { learnIdbPromise = null; reject(e); return; }
            req.onupgradeneeded = () => {
                const idb = req.result;
                if (!idb.objectStoreNames.contains(LEARN_STORE)) {
                    idb.createObjectStore(LEARN_STORE);
                }
            };
            req.onsuccess = () => {
                const idb = req.result;
                // iOS Safari can close the connection out from under us
                // (backgrounding, versionchange). Drop the cached handle so
                // the next call re-opens a fresh one instead of throwing
                // "The database is closing".
                idb.onclose = () => { learnIdbPromise = null; };
                idb.onversionchange = () => {
                    try { idb.close(); } catch (e) { /* ignore */ }
                    learnIdbPromise = null;
                };
                resolve(idb);
            };
            req.onerror = () => { learnIdbPromise = null; reject(req.error); };
        });
        return learnIdbPromise;
    }

    /**
     * Run fn(idb)->Promise against the learning IndexedDB, retrying once on
     * InvalidStateError — a cached connection in a "closing" state (common
     * on iOS) throws that when starting a transaction; a fresh connection
     * fixes it.
     */
    function withLearnIdb(fn) {
        return openLearnIdb().then(fn).catch(e => {
            // InvalidStateError = transaction on a closing connection;
            // AbortError = in-flight transaction aborted as it closed.
            // Both mean the cached handle is stale — re-open and retry once.
            if (e && (e.name === 'InvalidStateError' || e.name === 'AbortError')) {
                learnIdbPromise = null;
                return openLearnIdb().then(fn);
            }
            throw e;
        });
    }

    function learnIdbGet() {
        return withLearnIdb(idb => new Promise((resolve, reject) => {
            const tx = idb.transaction(LEARN_STORE, 'readonly');
            const req = tx.objectStore(LEARN_STORE).get('db');
            req.onsuccess = () => resolve(req.result || null);
            req.onerror = () => reject(req.error);
            tx.onabort = () => reject(tx.error || new Error('tx aborted'));
        }));
    }

    function learnIdbPut(db) {
        return withLearnIdb(idb => new Promise((resolve, reject) => {
            const tx = idb.transaction(LEARN_STORE, 'readwrite');
            tx.objectStore(LEARN_STORE).put(db, 'db');
            tx.oncomplete = resolve;
            tx.onerror = () => reject(tx.error);
            tx.onabort = () => reject(tx.error || new Error('tx aborted'));
        }));
    }

    function freshDB() {
        return {
            version: 1,
            settings: { budget: DEFAULT_BUDGET, autoApply: false, autoApplyV: 2, showKnown: true, disabledStories: [] },
            phrases: {}
        };
    }

    function normalizeDB(db) {
        db.settings = db.settings || {};
        if (typeof db.settings.budget !== 'number') db.settings.budget = DEFAULT_BUDGET;
        if (typeof db.settings.autoApply !== 'boolean') db.settings.autoApply = false;
        // One-time: force auto OFF for DBs that got autoApply=true as the
        // v2.4/2.5 default — auto is opt-in (thử nghiệm) until the site's
        // rendering behaviour is understood.
        if (db.settings.autoApplyV !== 2) {
            db.settings.autoApply = false;
            db.settings.autoApplyV = 2;
        }
        if (typeof db.settings.showKnown !== 'boolean') db.settings.showKnown = true;
        if (!Array.isArray(db.settings.disabledStories)) db.settings.disabledStories = [];
        return db;
    }

    /**
     * Merge `incoming` phrases into `base`, keeping whichever copy of each
     * phrase was updated most recently. `base` wins ties, and an entry with no
     * `updated` stamp counts as oldest — so the authoritative IndexedDB copy
     * (passed as `base`) is never clobbered by a stale localStorage snapshot of
     * the same word. That clobber was the bug that silently reverted a "known"
     * phrase back to "learning": Object.assign let the older localStorage copy
     * win, undoing a status saved in a prior session.
     */
    function mergePhrasesByRecency(base, incoming) {
        const out = Object.assign({}, base);
        for (const key in incoming) {
            const cur = out[key];
            const inc = incoming[key];
            if (!cur || (inc.updated || 0) > (cur.updated || 0)) out[key] = inc;
        }
        return out;
    }

    // Legacy / fallback copy in localStorage; null if absent or unparsable.
    function parseLocalStorageDB() {
        try {
            const raw = localStorage.getItem(DB_KEY);
            if (raw) {
                const db = JSON.parse(raw);
                if (db && db.phrases) return normalizeDB(db);
            }
        } catch (e) {
            console.error('STV-Learn: failed to parse localStorage DB', e);
        }
        return null;
    }

    /**
     * Synchronous read used everywhere. Before IndexedDB resolves this
     * bootstraps from the localStorage copy (or empty); initLearnDB then
     * swaps in the authoritative IndexedDB copy, keeping any phrases added
     * in the gap.
     */
    function loadDB() {
        if (!dbMem) dbMem = parseLocalStorageDB() || freshDB();
        return dbMem;
    }

    /**
     * Persist the learning DB: in-memory immediately, write-through to
     * IndexedDB asynchronously. learnIdbPut already retries a fresh
     * connection on the iOS "database is closing" error; if it still
     * fails we keep the change in memory and retry on the next save rather
     * than falling back to the (full) localStorage — that fallback only
     * threw QuotaExceeded and lost the data. localStorage is used only
     * when IndexedDB is genuinely unavailable (set during init).
     */
    function saveDB(db) {
        dbMem = db;
        if (learnIdbBroken) return saveDBToLocalStorage(db);
        learnIdbPut(db).catch(e => {
            reportError('Lưu DB vào IndexedDB thất bại — giữ trong bộ nhớ, sẽ thử lại lần lưu sau', e);
        });
        return true;
    }

    function saveDBToLocalStorage(db) {
        try {
            localStorage.setItem(DB_KEY, JSON.stringify(db));
            return true;
        } catch (e) {
            reportError('LƯU DB THẤT BẠI (thay đổi sẽ mất khi tải lại)', e);
            return false;
        }
    }

    /**
     * Load the authoritative DB from IndexedDB. One-time migration: an
     * existing localStorage copy is merged in and then DELETED — that
     * single key was ~700KB of the ~5MB iOS quota the site already fills,
     * which is what made every localStorage DB save throw QuotaExceeded.
     */
    async function initLearnDB() {
        try {
            let stored = await learnIdbGet();
            const legacy = parseLocalStorageDB();
            if (!stored || !stored.phrases) {
                stored = legacy || dbMem || freshDB();
            } else if (legacy) {
                // IndexedDB is authoritative; the localStorage copy only fills
                // in phrases IndexedDB lacks (or ones it genuinely updated more
                // recently). Never let it overwrite a newer saved status.
                stored.phrases = mergePhrasesByRecency(stored.phrases, legacy.phrases);
                stored.settings = stored.settings || legacy.settings;
            }
            if (dbMem) {
                // Edits made this session before IndexedDB resolved carry a
                // fresh `updated` stamp, so recency-merge keeps them; an
                // untouched stale bootstrap copy does not overwrite IndexedDB.
                stored.phrases = mergePhrasesByRecency(stored.phrases, dbMem.phrases);
            }
            stored = normalizeDB(stored);

            // One-time: fold the legacy global $X=X store into the DB and
            // delete it — it duplicated the DB and cost ~86KB of the
            // localStorage quota the site already fills.
            try {
                const legacyGlobal = localStorage.getItem(GLOBAL_KEY);
                if (legacyGlobal !== null) {
                    parseStorageEntries(legacyGlobal).forEach(en => {
                        if (en.isSelf && en.left) dbAddPhrase(stored, en.left);
                    });
                    localStorage.removeItem(GLOBAL_KEY);
                }
            } catch (e) {
                reportError('Gộp CHINESE_CHARACTERS thất bại', e);
            }

            dbMem = stored;
            dbReady = true;
            await learnIdbPut(dbMem);
            localStorage.removeItem(DB_KEY); // reclaim quota headroom
        } catch (e) {
            learnIdbBroken = true;
            dbReady = true; // localStorage copy is authoritative in fallback
            reportError('IndexedDB không dùng được — DB học dùng localStorage', e);
        }
        // Content may have rendered while the DB was loading — rerun the
        // chapter passes now that writes are allowed (no-ops without text).
        try { autoApplyChapter(); } catch (e) { reportError('Tự động áp dụng thất bại', e); }
        try { updateChapterDiagnostics(); } catch (e) { /* observer will retry */ }
        try { annotateRenderedPhrases(); } catch (e) { /* observer will retry */ }
        if (panelEl) updatePanelStats();
    }

    function dbAddPhrase(db, phrase, manual) {
        phrase = phrase.trim();
        if (!phrase || db.phrases[phrase]) return false;
        db.phrases[phrase] = {
            added: todayStr(),
            status: 'learning',
            exposures: 0,
            lapses: 0,
            lastSeen: null,
            hv: '',
            meaning: '',
            updated: Date.now()
        };
        if (manual) db.phrases[phrase].manual = true;
        return true;
    }

    /**
     * Parse a site storage value ("$X=Y~//~...") into entries.
     * Returns [{ raw, left, right, isSelf }]
     */
    function parseStorageEntries(value) {
        return (value || '')
            .split('~//~')
            .filter(e => e.trim())
            .map(raw => {
                const m = raw.match(/^\$(.+)=(.+)$/);
                if (!m) return { raw, left: null, right: null, isSelf: false };
                const left = m[1].trim();
                const right = m[2].trim();
                return { raw, left, right, isSelf: left === right };
            });
    }

    /**
     * Single-character names break the machine translation badly (是, 了
     * etc. are everywhere and wreck whole sentences), so they are never
     * materialized into story storage. They stay in the DB for tooltip
     * recognition and for Scan's known-character set.
     */
    function isMaterializable(phrase) {
        return [...phrase].length >= 2;
    }

    /**
     * Which phrases render this session:
     *   - ALL "known" (learned) phrases show as Chinese — no budget.
     *   - up to `budget` "learning" (new) phrases show as learning.
     * The learning pick is deliberately simple (no SRS): longest phrases
     * first (they carry the most reading value and are the hardest to pick
     * up incidentally), same length broken by a STABLE hash so the choice
     * is arbitrary-but-consistent — the set doesn't reshuffle on re-render
     * or reload; variety comes from different chapters holding different
     * words. lastSeen/exposures are still tracked (for the "đã thuộc"
     * suggestion) but no longer steer selection.
     * Single-character phrases are excluded (see isMaterializable).
     */
    // Stable, order-independent hash of a phrase → used only as a
    // deterministic tiebreak among equal-length learning phrases.
    function phraseHash(s) {
        let h = 0;
        for (let i = 0; i < s.length; i++) {
            h = (Math.imul(h, 31) + s.charCodeAt(i)) | 0;
        }
        return h >>> 0;
    }

    // Learning-phrase ordering: longer first, then a stable pseudo-random
    // tiebreak. (To reshuffle same-length picks on every load instead, swap
    // phraseHash(a)/phraseHash(b) for Math.random()-based values.)
    function learningSelectionCompare(a, b) {
        const la = [...a].length, lb = [...b].length;
        if (la !== lb) return lb - la;          // longer phrase first
        const ha = phraseHash(a), hb = phraseHash(b);
        if (ha !== hb) return ha - hb;          // stable "random" tiebreak
        return a < b ? -1 : a > b ? 1 : 0;      // last resort: deterministic
    }

    function selectActivePhrases(db) {
        const known = [];
        const learning = [];
        let singles = 0;
        Object.entries(db.phrases).forEach(([phrase, info]) => {
            if (!isMaterializable(phrase)) { singles++; return; }
            if (info.status === 'known') known.push(phrase);
            else learning.push(phrase);
        });

        learning.sort(learningSelectionCompare);

        return {
            known,
            learningActive: learning.slice(0, db.settings.budget),
            learningTotal: learning.length,
            singles
        };
    }

    /**
     * Reconstruct this chapter's raw Chinese text from the rendered DOM:
     * each <i t> contributes its original Chinese (t), real text nodes and
     * <br> are preserved so phrase boundaries are real. Used to detect which
     * collected phrases actually occur in the chapter.
     *
     * Whitespace-only text nodes are DROPPED: the site space-separates its
     * Vietnamese tokens, so a phrase it splits across consecutive <i t>
     * segments (e.g. 你好 → <i t="你">…</i> <i t="好">…</i>) would otherwise
     * reconstruct as "你 好" and fail text.includes("你好"). Skipping the
     * separator nodes mirrors nextAdjacentSegment, which already treats a
     * whitespace-only sibling as a non-boundary when stitching segments.
     */
    function reconstructChapterText() {
        const boxes = document.querySelectorAll('.contentbox');
        const roots = boxes.length ? [...boxes] : [];
        if (!roots.length) return '';
        let out = '';
        const walk = node => {
            node.childNodes.forEach(n => {
                if (n.nodeType === Node.TEXT_NODE) {
                    if (n.textContent.trim()) out += n.textContent;
                } else if (n.nodeType === Node.ELEMENT_NODE) {
                    if (n.tagName === 'I' && n.hasAttribute('t')) out += n.getAttribute('t');
                    else if (n.tagName === 'BR') out += '\n';
                    else walk(n);
                }
            });
        };
        roots.forEach(walk);
        return out;
    }

    /**
     * Lefts of real translation names ($X=Y, X≠Y) in this story's storage.
     * Learn mode must never touch these: a phrase the user named keeps
     * rendering as their chosen Vietnamese name, never as kept Chinese,
     * and must not occupy a learning budget slot.
     */
    function storyNameSet(storyKey) {
        const set = new Set();
        if (!storyKey) return set;
        parseStorageEntries(localStorage.getItem(storyKey)).forEach(e => {
            if (!e.isSelf && e.left) set.add(e.left);
        });
        return set;
    }

    /**
     * Like selectActivePhrases, but restricted to phrases that actually
     * appear in this chapter's text — so budget slots aren't wasted on
     * phrases absent from the chapter — and excluding phrases that are
     * names in this story (see storyNameSet). Returns the full active
     * list (known + budgeted learning) plus diagnostics.
     */
    function selectActiveForChapter(db, text, nameSet) {
        const known = [];
        const learning = [];
        Object.entries(db.phrases).forEach(([phrase, info]) => {
            if (!isMaterializable(phrase)) return;
            if (nameSet && nameSet.has(phrase)) return; // named → Vietnamese
            if (!text.includes(phrase)) return; // present in this chapter only
            if (info.status === 'known') known.push(phrase);
            else learning.push(phrase);
        });
        learning.sort(learningSelectionCompare);
        const learningActive = learning.slice(0, db.settings.budget);
        const active = [
            ...(db.settings.showKnown ? known : []),
            ...learningActive
        ];
        return {
            active,
            knownPresent: known.length,
            learningActive: learningActive.length,
            learningPresent: learning.length,
            knownList: known,
            learningList: learning // longest-first, present in this chapter
        };
    }

    // =====================================================================
    // MANUAL apply via the site's own name mechanism (localStorage).
    //
    // The user presses "Áp dụng" in the panel: we pick this chapter's
    // active $X=X set (budgeted SRS, presence-filtered) and write it to
    // story storage; the SITE renders the keeps when it reads storage on
    // the next load. Nothing writes story storage automatically anymore —
    // on mobile the chapter content loads late and an automatic write
    // raced the site's read, clobbering manual additions.
    // =====================================================================

    // Panel diagnostics for the current chapter.
    let chapterLearningActive = null;   // learning phrases saved in storage + present
    let chapterLearningPresent = null;  // learning phrases present in the text
    let chapterRenderedLearning = null; // learning phrases actually shown (DOM read)

    /**
     * Materialize an active phrase list into the story's storage:
     *  - real translation names ($X=Y, X≠Y) are kept untouched
     *  - single-char $X=X the user added to THIS story stay (story-local)
     *  - $X=X entries are written for the active set (unless an explicit
     *    translation already exists for that phrase)
     */
    function writeActiveToStorage(storyKey, activeList) {
        const active = new Set(activeList);
        const entries = parseStorageEntries(localStorage.getItem(storyKey));
        const keep = entries.filter(e =>
            !e.isSelf || (e.left && !isMaterializable(e.left))
        );
        const explicitLefts = new Set(keep.map(e => e.left).filter(Boolean));
        const selfEntries = [...active]
            .filter(p => !explicitLefts.has(p))
            .map(p => ({ raw: `$${p}=${p}`, left: p }));
        const all = [...keep, ...selfEntries];
        all.sort((a, b) => {
            const la = a.left ? a.left.length : a.raw.length;
            const lb = b.left ? b.left.length : b.raw.length;
            return la - lb;
        });
        try {
            localStorage.setItem(storyKey, all.length ? all.map(e => e.raw).join('~//~') + '~//~' : '');
        } catch (e) {
            reportError('Ghi kho truyện thất bại', e);
        }
    }

    /**
     * Append one $X=X entry to story storage right away (explicit user
     * add — allowed to exceed the budget). The phrase shows after the
     * next reload without needing an "Áp dụng" pass.
     */
    function appendSelfEntryToStory(phrase) {
        const storyKey = getLocalStorageKeyFromURL();
        if (!storyKey) return;
        try {
            const entries = parseStorageEntries(localStorage.getItem(storyKey));
            if (entries.some(en => en.left === phrase)) return;
            entries.push({ raw: `$${phrase}=${phrase}`, left: phrase });
            entries.sort((a, b) => {
                const la = a.left ? a.left.length : a.raw.length;
                const lb = b.left ? b.left.length : b.raw.length;
                return la - lb;
            });
            localStorage.setItem(storyKey, entries.map(en => en.raw).join('~//~') + '~//~');
        } catch (e) {
            reportError('Ghi kho truyện thất bại', e);
        }
    }

    /**
     * document-start: record what the story key held when we arrived
     * (debug only — no writes happen automatically anymore).
     */
    function recordStorageProbe() {
        const storyKey = getLocalStorageKeyFromURL();
        if (!storyKey) return;
        DBG.storyKeyAtStart = storyKey;
        DBG.selfCountAtStart = parseStorageEntries(localStorage.getItem(storyKey))
            .filter(e => e.isSelf).length;
    }

    /**
     * Re-render the chapter via the site's own pipeline (same function the
     * Chạy button calls) so a just-written name set displays immediately.
     */
    function siteReRender() {
        try {
            if (typeof excute === 'function') { excute(); return true; }
        } catch (e) {
            reportError('Re-render (excute) thất bại', e);
        }
        return false;
    }

    // Auto re-render budget per chapter (pathname) per page load. One was
    // not enough: on mobile the first attempt fires while the site is
    // still streaming/translating content, and the site's own pipeline
    // then overwrites it — later content batches re-trigger the pass, so
    // each gets another chance. The fixed-point set construction stops
    // the retries as soon as the rendered set matches the written one,
    // and the cap stops phrases the site never renders as their own
    // segment from looping excute().
    const AUTO_RERENDER_MAX = 3;
    const autoRenderCounts = {};

    /**
     * Core apply: choose this chapter's active set, write it to story
     * storage, and re-render so it shows NOW (not from the next chapter —
     * with thousands of learning phrases, the set picked for chapter N
     * almost never overlaps chapter N+1, which made next-load semantics
     * useless in practice).
     *
     * The set is built by ADOPTING the learning phrases already rendered
     * as Chinese and topping up to the budget by SRS from phrases present
     * in the chapter. That makes reruns fixed points: after our own
     * re-render the adopted set equals the written set, nothing changes,
     * no further re-render — and reloads keep the same set instead of
     * rotating (rendered phrases would otherwise drop in SRS rank the
     * moment they're seen).
     *
     * Runs auto (observer, silent, re-render once per chapter) and manual
     * (Áp dụng button, notifications, re-render always). Returns true if
     * a set was applied.
     */
    function applyChapterSet(manual) {
        if (!dbReady) {
            if (manual) showNotification('DB học đang tải — đợi 1–2 giây rồi bấm lại', 'error');
            return false;
        }
        const storyKey = getLocalStorageKeyFromURL();
        if (!storyKey) {
            if (manual) showNotification('Không xác định được key truyện từ URL', 'error');
            return false;
        }
        const db = loadDB();
        if (db.settings.disabledStories.includes(storyKey)) {
            if (manual) showNotification('Truyện này đang tắt học — bật lại trong bảng Học rồi thử lại', 'error');
            return false;
        }
        const text = reconstructChapterText();
        if (!text) {
            if (manual) showNotification('Chưa thấy nội dung chương — đợi trang tải xong rồi bấm lại', 'error');
            return false;
        }

        const nameSet = storyNameSet(storyKey);
        const sel = selectActiveForChapter(db, text, nameSet);

        // Adopt the learning phrases the site is already rendering as kept
        // Chinese (including phrases split across several segments).
        const renderedNow = [];
        const seenT = new Set();
        findRenderedKeptPhrases(db, nameSet).forEach(({ phrase }) => {
            if (seenT.has(phrase)) return;
            const info = db.phrases[phrase];
            if (info && info.status !== 'known') {
                seenT.add(phrase);
                renderedNow.push(phrase);
            }
        });

        // If the rendered set exceeds the budget (e.g. a just-added manual
        // phrase on top of a full set), trim non-manual phrases first.
        renderedNow.sort((a, b) =>
            (db.phrases[b].manual ? 1 : 0) - (db.phrases[a].manual ? 1 : 0));

        const budget = db.settings.budget;
        const learning = renderedNow.slice(0, budget);
        const have = new Set(learning);
        for (const p of sel.learningList) {
            if (learning.length >= budget) break;
            if (!have.has(p)) { have.add(p); learning.push(p); }
        }
        const active = [...(db.settings.showKnown ? sel.knownList : []), ...learning];

        writeActiveToStorage(storyKey, active);
        DBG.lastWriteCount = active.length;
        DBG.selfCountAfterWrite = parseStorageEntries(localStorage.getItem(storyKey))
            .filter(e => e.isSelf).length;

        // Re-render only when the written set differs from what's shown.
        const changed = renderedNow.length > budget ||
            learning.some(p => !seenT.has(p));
        const path = window.location.pathname;
        let reRendered = false;
        const tries = autoRenderCounts[path] || 0;
        if (changed && (manual || tries < AUTO_RERENDER_MAX)) {
            if (!manual) autoRenderCounts[path] = tries + 1;
            // Count exposures against the final render, not the pre-apply one.
            sessionStorage.removeItem('stv-exposed:' + path);
            reRendered = siteReRender();
        }

        updateChapterDiagnostics();
        updatePanelStats();

        if (manual) {
            const knownNote = (db.settings.showKnown && sel.knownPresent)
                ? ` + ${sel.knownPresent} đã thuộc` : '';
            showNotification(
                `Đã lưu ${learning.length}/${sel.learningPresent} cụm đang học${knownNote}` +
                (!changed ? ' — đang hiển thị đủ'
                    : reRendered ? ' — nếu chưa hiện, thử nút Chạy / tải lại trang (F5)'
                    : ' — tải lại trang (F5) để hiển thị'),
                'success'
            );
        }
        return true;
    }

    function autoApplyChapter() {
        const db = dbReady ? loadDB() : null;
        if (!db || !db.settings.autoApply) return;
        applyChapterSet(false);
    }

    function applyBudgetNow() {
        try {
            applyChapterSet(true);
        } catch (e) {
            reportError('Áp dụng thất bại', e);
        }
    }

    /**
     * After render (READ-ONLY): report this chapter's state in the panel —
     * how many learning phrases are present in the text, how many of those
     * are saved in story storage, and how many actually rendered as
     * Chinese. Never writes story storage (that's the Áp dụng button).
     */
    function updateChapterDiagnostics() {
        DBG.syncSkipped = null;
        const storyKey = getLocalStorageKeyFromURL();
        if (!storyKey) { DBG.syncSkipped = 'không có key truyện'; return; }
        const db = loadDB();
        const text = reconstructChapterText();
        if (!text) { DBG.syncSkipped = 'chưa thấy nội dung chương'; return; }

        const sel = selectActiveForChapter(db, text, storyNameSet(storyKey));

        const storedSelf = new Set(parseStorageEntries(localStorage.getItem(storyKey))
            .filter(e => e.isSelf).map(e => e.left));
        const storedLearning = [...storedSelf].filter(p =>
            p && isMaterializable(p) && text.includes(p) &&
            db.phrases[p] && db.phrases[p].status !== 'known');

        // Count distinct learning phrases actually rendered as kept Chinese
        // (multi-segment aware), restricted to the set we wrote to storage.
        const rendered = new Set();
        findRenderedKeptPhrases(db, storyNameSet(storyKey)).forEach(({ phrase }) => {
            if (storedSelf.has(phrase) &&
                db.phrases[phrase] && db.phrases[phrase].status !== 'known') {
                rendered.add(phrase);
            }
        });

        chapterLearningActive = storedLearning.length;
        chapterLearningPresent = sel.learningPresent;
        chapterRenderedLearning = rendered.size;
        if (panelEl) updatePanelStats(Object.keys(lastChapterCounts).length);
    }

    // Longest DB phrase length in characters (bounds the segment look-ahead
    // in findRenderedKeptPhrases). Recomputed lazily when the DB changes.
    function maxPhraseChars(db) {
        let max = 0;
        for (const p in db.phrases) {
            const len = [...p].length;
            if (len > max) max = len;
        }
        return Math.min(max, 8); // clamp: longer runs are clauses, not vocab
    }

    /**
     * Find every DB phrase rendered as kept Chinese in the current chapter,
     * INCLUDING phrases the site splits across several consecutive <i t>
     * segments — their t attributes concatenate to the phrase, and each
     * fragment displays its own Chinese. A single <i t="X">X</i> is just the
     * length-1 case. Greedy longest match, left to right; each segment
     * belongs to at most one match. Returns [{ phrase, els }] in document
     * order. Named phrases ($X=Y) render as Vietnamese so they never match.
     */
    function findRenderedKeptPhrases(db, nameSet) {
        const maxChars = maxPhraseChars(db);
        if (maxChars < 1) return [];
        const out = [];
        const consumed = new Set();
        document.querySelectorAll('.contentbox i[t]').forEach(startEl => {
            if (consumed.has(startEl)) return;
            let concat = '';
            const els = [];
            let best = null;
            let el = startEl;
            while (el && !consumed.has(el)) {
                const t = (el.getAttribute('t') || '').trim();
                if (!t || el.textContent.trim() !== t) break; // not kept-Chinese
                concat += t;
                els.push(el);
                if ([...concat].length > maxChars) break;
                if (db.phrases[concat] && isMaterializable(concat) &&
                    !(nameSet && nameSet.has(concat))) {
                    best = { phrase: concat, els: els.slice() };
                }
                el = nextAdjacentSegment(el);
            }
            if (best) {
                best.els.forEach(e => consumed.add(e));
                out.push(best);
            }
        });
        return out;
    }

    // =====================================================================
    // Annotation: find kept-Chinese occurrences in the rendered chapter,
    // tag them for tooltips, harvest hv/meaning, count exposures.
    //
    // Chapter segments render as:
    //   <i h="hán việt" t="中文" v="nghĩa1/nghĩa2" p="pos" id="ranN">text</i>
    // A kept phrase renders with text equal to its t attribute.
    // =====================================================================

    // Distinct phrases rendered as Chinese in the current chapter,
    // with occurrence counts — feeds the panel's chapter overview.
    let lastChapterCounts = {};

    function annotateRenderedPhrases() {
        const db = loadDB();
        const counts = {};
        let dirty = false;

        // Clear our prior markers first. The site re-renders by mutating the
        // existing <i> elements in place (reusing them), so a phrase stamped
        // in an earlier render — e.g. 三人的关系 when it was fully kept —
        // would otherwise linger on an element whose text has since changed
        // back to the Vietnamese translation, and a tap would show the wrong
        // (stale) phrase. Re-stamp fresh from the current render below.
        document.querySelectorAll('i.stv-learn-phrase, i[data-stv-phrase]').forEach(el => {
            el.classList.remove('stv-learn-phrase', 'stv-learn-learning');
            delete el.dataset.stvPhrase;
        });

        // Harvest the Hán-Việt reading (h) for any single-segment DB phrase,
        // even when shown as translation — h is present regardless of
        // display. The site's v "meaning" is unreliable MT, so meanings come
        // from CC-CEDICT, not the page.
        document.querySelectorAll('i[t]').forEach(el => {
            const t = (el.getAttribute('t') || '').trim();
            if (!t) return;
            const info = db.phrases[t];
            if (!info || info.hv) return;
            const h = (el.getAttribute('h') || '').trim();
            if (h) { info.hv = h; dirty = true; }
        });

        // Tag kept-Chinese phrases (multi-segment aware) for tooltip /
        // underline / counts.
        const nameSet = storyNameSet(getLocalStorageKeyFromURL());
        findRenderedKeptPhrases(db, nameSet).forEach(({ phrase, els }) => {
            const info = db.phrases[phrase];

            // Multi-segment phrase with no HV yet: join the fragments' h
            // (HV is per-syllable, so 修 "tu" + 炼 "luyện" → "tu luyện").
            if (!info.hv && els.length > 1) {
                const hv = els.map(e => (e.getAttribute('h') || '').trim())
                    .filter(Boolean).join(' ');
                if (hv) { info.hv = hv; dirty = true; }
            }

            // Stamp the FULL phrase on every segment of the run so the
            // tooltip shows the whole phrase even when the user hovers a
            // single fragment of it.
            els.forEach(el => {
                el.classList.add('stv-learn-phrase');
                el.classList.toggle('stv-learn-learning', info.status === 'learning');
                el.dataset.stvPhrase = phrase;
            });
            counts[phrase] = (counts[phrase] || 0) + 1;
        });

        // Exposure counting, once per chapter (keyed by pathname).
        const chapterFlag = 'stv-exposed:' + window.location.pathname;
        if (!sessionStorage.getItem(chapterFlag) && Object.keys(counts).length) {
            Object.entries(counts).forEach(([phrase, n]) => {
                const info = db.phrases[phrase];
                info.exposures += Math.min(n, MAX_EXPOSURES_PER_CHAPTER);
                info.lastSeen = todayStr();
                info.updated = Date.now();
            });
            sessionStorage.setItem(chapterFlag, '1');
            dirty = true;
        }

        if (dirty) saveDB(db);
        lastChapterCounts = counts;
        updatePanelStats(Object.keys(counts).length);
        updateChapterOverview();
    }

    /**
     * Re-annotate (debounced) whenever the site inserts chapter content.
     */
    function watchForChapterContent() {
        let timer = null;
        const schedule = () => {
            clearTimeout(timer);
            timer = setTimeout(() => {
                // Auto-apply writes the set for the NEXT chapter load, then
                // the read-only passes report state and annotate/harvest the
                // rendered keeps. Each step isolated: one failing must not
                // silently kill the others.
                try { autoApplyChapter(); } catch (e) { reportError('Tự động áp dụng thất bại', e); }
                try { updateChapterDiagnostics(); } catch (e) { reportError('Đọc trạng thái chương thất bại', e); }
                try { annotateRenderedPhrases(); } catch (e) { reportError('Đánh dấu cụm thất bại', e); }
            }, 1500);
        };
        const observer = new MutationObserver(mutations => {
            for (const mutation of mutations) {
                for (const node of mutation.addedNodes) {
                    if (node.nodeType === Node.ELEMENT_NODE &&
                        (node.matches && node.matches('i[t]') || node.querySelector && node.querySelector('i[t]'))) {
                        schedule();
                        return;
                    }
                }
            }
        });
        observer.observe(document.body, { childList: true, subtree: true });
        schedule(); // initial pass for content already present
    }

    // =====================================================================
    // Tooltip: hover/tap a kept phrase → pinyin + Hán-Việt + meaning +
    // audio + grade buttons
    // =====================================================================

    let tooltipEl = null;
    let tooltipHideTimer = null;
    let tooltipPhrase = null;

    function isTouchDevice() {
        return window.matchMedia('(pointer: coarse)').matches;
    }

    function ensureTooltip() {
        if (tooltipEl) return tooltipEl;
        tooltipEl = document.createElement('div');
        tooltipEl.id = 'stv-learn-tooltip';
        tooltipEl.addEventListener('mouseenter', () => clearTimeout(tooltipHideTimer));
        tooltipEl.addEventListener('mouseleave', scheduleTooltipHide);
        document.body.appendChild(tooltipEl);
        return tooltipEl;
    }

    function showTooltipFor(el) {
        const db = loadDB();
        // Show exactly what was tapped. If the segment's own t is itself a DB
        // phrase, use it — two adjacent words the greedy matcher glued into
        // one run (不冷 不热 stamped as 不冷不热) must each show their own
        // tooltip. Fall back to the full phrase stamped during annotation only
        // when the segment alone isn't a phrase, i.e. it's a fragment of a
        // site-split word (修 of 修炼).
        const own = (el.getAttribute('t') || '').trim();
        const ownIsPhrase = !!(own && db.phrases[own]);
        const phrase = ownIsPhrase ? own : (el.dataset.stvPhrase || own || '').trim();
        if (!phrase) return;
        const info = db.phrases[phrase];
        if (!info) return;
        // A self-contained segment uses its own per-syllable reading; only a
        // reconstructed split word uses the joined hv harvested into the DB.
        const multiSeg = !ownIsPhrase && !!el.dataset.stvPhrase;

        tooltipPhrase = phrase;
        const tip = ensureTooltip();
        const py = getPinyin(phrase);
        // For a single-segment phrase the element's own h is the reading;
        // for a multi-segment one use the joined hv harvested into the DB.
        const hv = ((multiSeg ? info.hv : el.getAttribute('h')) || info.hv || '').trim();
        // Meaning is filled asynchronously from CC-CEDICT (see fillMeaning).
        const statusLabel = info.status === 'known' ? 'Đã thuộc' : 'Đang học';
        const suggest = info.status === 'learning' && info.exposures >= PROMOTE_SUGGEST_AT;

        tip.innerHTML = `
            <span class="stv-tip-close" title="Đóng">✕</span>
            <div class="stv-tip-phrase">${phrase}</div>
            <div class="stv-tip-pinyin">${py}</div>
            ${hv ? `<div class="stv-tip-hv">HV: ${hv}</div>` : ''}
            <div class="stv-tip-meaning" id="stv-tip-meaning"></div>
            <div class="stv-tip-meta">${statusLabel} · gặp ${info.exposures} lần${info.lapses ? ` · quên ${info.lapses}` : ''}</div>
            ${suggest ? '<div class="stv-tip-suggest">Gặp nhiều rồi — đã thuộc chưa?</div>' : ''}
            <div class="stv-tip-actions">
                <button data-act="speak" title="Phát âm">🔊</button>
                ${info.status === 'learning'
                    ? `<button data-act="promote" ${suggest ? 'class="stv-suggested"' : ''} title="Đánh dấu đã thuộc">✓ Thuộc</button>`
                    : '<button data-act="demote" title="Chuyển lại đang học">↩ Học lại</button>'}
                <button data-act="lapse" title="Quên nghĩa — ưu tiên hiện lại">✗ Quên</button>
            </div>
        `;

        const mobile = isTouchDevice();
        tip.classList.toggle('stv-mobile', mobile);
        tip.style.display = 'block';
        if (mobile) {
            // Bottom sheet — positioned by CSS, not inline styles.
            tip.style.left = '';
            tip.style.top = '';
        } else {
            const rect = el.getBoundingClientRect();
            tip.style.left = Math.max(8, Math.min(
                window.scrollX + rect.left,
                window.scrollX + document.documentElement.clientWidth - tip.offsetWidth - 8
            )) + 'px';
            tip.style.top = (window.scrollY + rect.bottom + 6) + 'px';
        }

        fillMeaning(phrase);
    }

    /**
     * Asynchronously fill the tooltip's meaning line from CC-CEDICT.
     * Guards against the user having moved to another phrase meanwhile.
     */
    async function fillMeaning(phrase) {
        const slot = () => tooltipEl && tooltipEl.querySelector('#stv-tip-meaning');
        let el = slot();
        if (!el) return;

        if (!(await isDictReady())) {
            if (tooltipPhrase === phrase && slot()) {
                slot().innerHTML = '<span class="stv-tip-nodict">Tải từ điển trong bảng Học để xem nghĩa</span>';
            }
            return;
        }

        const m = await lookupMeaning(phrase);
        if (tooltipPhrase !== phrase) return; // moved on
        el = slot();
        if (!el) return;
        el.textContent = '';
        if (!m) {
            // No exact match (and not an A-not-A) — show a quiet note
            // rather than a misleading per-character breakdown.
            const note = document.createElement('span');
            note.className = 'stv-tip-nomatch';
            note.textContent = 'Không có nghĩa khớp cả cụm';
            el.appendChild(note);
        } else if (m.kind === 'anota') {
            // Show the base word's meaning, labelled so the reader knows
            // which word the "có … không" question is about.
            const base = document.createElement('span');
            base.className = 'stv-tip-base';
            base.textContent = m.base;
            el.appendChild(base);
            el.appendChild(document.createTextNode(' ' + m.text));
            const note = document.createElement('div');
            note.className = 'stv-tip-note';
            note.textContent = 'dạng hỏi “có … không”';
            el.appendChild(note);
        } else {
            el.textContent = m.text;
        }
    }

    function scheduleTooltipHide() {
        clearTimeout(tooltipHideTimer);
        tooltipHideTimer = setTimeout(() => {
            if (tooltipEl) tooltipEl.style.display = 'none';
            tooltipPhrase = null;
        }, 250);
    }

    function handleTooltipAction(action) {
        if (!tooltipPhrase) return;
        const phrase = tooltipPhrase;

        if (action === 'speak') {
            speakText(phrase);
            return;
        }

        const db = loadDB();
        const info = db.phrases[phrase];
        if (!info) return;

        if (action === 'promote') {
            info.status = 'known';
            showNotification(`"${phrase}" → đã thuộc. Slot trống cho từ mới — bấm Áp dụng để đổi ngay!`, 'success');
        } else if (action === 'demote') {
            info.status = 'learning';
            showNotification(`"${phrase}" → học lại`, 'info');
        } else if (action === 'lapse') {
            info.lapses++;
            info.lastSeen = null; // jump the queue at the next Áp dụng
            if (info.status === 'known') info.status = 'learning';
            showNotification(`"${phrase}" sẽ được ưu tiên hiện lại`, 'info');
        }
        info.updated = Date.now();
        saveDB(db);
        if (tooltipEl) tooltipEl.style.display = 'none';
        updatePanelStats();
    }

    function setupTooltipDelegation() {
        document.addEventListener('mouseover', e => {
            const el = e.target.closest && e.target.closest('.stv-learn-phrase');
            if (el) {
                clearTimeout(tooltipHideTimer);
                showTooltipFor(el);
            }
        });
        document.addEventListener('mouseout', e => {
            // Touch browsers fire unreliable mouseout right after a tap,
            // which would close the sheet immediately — close is explicit there.
            if (isTouchDevice()) return;
            const el = e.target.closest && e.target.closest('.stv-learn-phrase');
            if (el) scheduleTooltipHide();
        });
        // Tap support (phone reading): tap a phrase to show, tap elsewhere to hide.
        document.addEventListener('click', e => {
            if (tooltipEl && tooltipEl.contains(e.target)) {
                if (e.target.closest('.stv-tip-close')) {
                    tooltipEl.style.display = 'none';
                    tooltipPhrase = null;
                    return;
                }
                const btn = e.target.closest('button[data-act]');
                if (btn) handleTooltipAction(btn.dataset.act);
                return;
            }
            const el = e.target.closest && e.target.closest('.stv-learn-phrase');
            if (el) {
                clearTimeout(tooltipHideTimer);
                showTooltipFor(el);
            } else if (tooltipEl) {
                tooltipEl.style.display = 'none';
            }
        });
    }

    /**
     * Speak arbitrary text via speech synthesis (zh-CN).
     */
    function speakText(text) {
        if (!('speechSynthesis' in window)) {
            showNotification('Speech synthesis not supported in this browser', 'error');
            return;
        }
        const utterance = new SpeechSynthesisUtterance(text);
        utterance.lang = 'zh-CN';
        utterance.rate = 0.85;
        const voices = speechSynthesis.getVoices();
        const zhVoice = voices.find(v => v.lang && v.lang.toLowerCase().startsWith('zh'));
        if (zhVoice) utterance.voice = zhVoice;
        speechSynthesis.cancel();
        speechSynthesis.speak(utterance);
    }

    // =====================================================================
    // Dictionary (CC-CEDICT) — reliable, community-maintained meanings.
    //
    // Downloaded once (~25 MB) from the krmanik/cedict-json mirror (CORS-
    // enabled GitHub raw), stored per-entry in IndexedDB keyed by simplified
    // string, so lookups are local + offline afterwards. The site's own v
    // "meaning" (vietphrase MT) is NOT trusted and not used.
    // =====================================================================

    const DICT_URL = 'https://raw.githubusercontent.com/krmanik/cedict-json/master/all_cedict.json';
    const DICT_DB = 'STV_DICT_DB';
    const DICT_STORE = 'cedict';
    let dictDbPromise = null;
    let dictReadyCache = null; // null = unknown, true/false once checked
    const meaningCache = new Map();

    function openDictDb() {
        if (dictDbPromise) return dictDbPromise;
        dictDbPromise = new Promise((resolve, reject) => {
            const req = indexedDB.open(DICT_DB, 1);
            req.onupgradeneeded = () => {
                const idb = req.result;
                if (!idb.objectStoreNames.contains(DICT_STORE)) {
                    idb.createObjectStore(DICT_STORE); // key = simplified (external)
                }
            };
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
        });
        return dictDbPromise;
    }

    function dictGet(key) {
        return openDictDb().then(idb => new Promise((resolve, reject) => {
            const tx = idb.transaction(DICT_STORE, 'readonly');
            const req = tx.objectStore(DICT_STORE).get(key);
            req.onsuccess = () => resolve(req.result || null);
            req.onerror = () => reject(req.error);
        }));
    }

    function dictCount() {
        return openDictDb().then(idb => new Promise((resolve, reject) => {
            const tx = idb.transaction(DICT_STORE, 'readonly');
            const req = tx.objectStore(DICT_STORE).count();
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
        }));
    }

    async function isDictReady() {
        if (dictReadyCache !== null) return dictReadyCache;
        try {
            dictReadyCache = (await dictCount()) > 0;
        } catch (e) {
            dictReadyCache = false;
        }
        return dictReadyCache;
    }

    // Flatten a CC-CEDICT entry's definitions object into one gloss string.
    function flattenDefs(entry) {
        if (!entry || !entry.definitions) return '';
        return Object.values(entry.definitions)
            .join(' ')
            .replace(/\s*;\s*$/, '')
            .trim();
    }

    async function downloadDict() {
        showNotification('Đang tải từ điển CC-CEDICT (~25MB)…', 'info');
        let json;
        try {
            const res = await fetch(DICT_URL);
            if (!res.ok) throw new Error('HTTP ' + res.status);
            json = await res.json();
        } catch (e) {
            console.error('STV-Dict: download failed', e);
            showNotification('Tải từ điển thất bại — kiểm tra mạng rồi thử lại', 'error');
            return false;
        }

        const idb = await openDictDb();
        const keys = Object.keys(json);
        const CHUNK = 5000;
        for (let i = 0; i < keys.length; i += CHUNK) {
            await new Promise((resolve, reject) => {
                const tx = idb.transaction(DICT_STORE, 'readwrite');
                const store = tx.objectStore(DICT_STORE);
                for (let j = i; j < Math.min(i + CHUNK, keys.length); j++) {
                    store.put(flattenDefs(json[keys[j]]), keys[j]);
                }
                tx.oncomplete = resolve;
                tx.onerror = () => reject(tx.error);
            });
            if (i % 25000 === 0) {
                showNotification(`Đang lưu từ điển… ${Math.round(i / keys.length * 100)}%`, 'info');
            }
        }
        dictReadyCache = true;
        meaningCache.clear();
        showNotification(`Từ điển sẵn sàng: ${keys.length} mục (offline)`, 'success');
        updateDictStatus();
        return true;
    }

    /**
     * Detect a Chinese A-not-A question and return the base word being
     * asked about, or null. The verb/adjective is repeated around the
     * negator (不 or 没):
     *   开不开心 → 开心   好不好 → 好   是不是 → 是
     *   有没有 → 有       喜不喜欢 → 喜欢   喜欢不喜欢 → 喜欢
     * This construction is everywhere in dialogue, and a per-character
     * reading of it ("开 to open · 不 not · 开心 happy") is nonsense.
     */
    function aNotABase(phrase) {
        const chars = [...phrase];
        if (chars.length < 3) return null;
        const negIdx = chars.findIndex(c => c === '不' || c === '没');
        // Negator must sit between two parts (not first/last char).
        if (negIdx <= 0 || negIdx === chars.length - 1) return null;
        const before = chars.slice(0, negIdx).join('');
        const after = chars.slice(negIdx + 1).join('');
        // The part after the negator must restate the part before it.
        return after.startsWith(before) ? after : null;
    }

    /**
     * Look up a phrase's meaning from CC-CEDICT. Returns { text, kind }
     * or null. kind is 'exact' (whole phrase is a dictionary entry) or
     * 'anota' (an A-not-A question resolved to its base word, `base`).
     * Anything else returns null: the old per-character fallback produced
     * misleading glosses, so a partial phrase shows no meaning rather than
     * a wrong one.
     */
    async function lookupMeaning(phrase) {
        if (meaningCache.has(phrase)) return meaningCache.get(phrase);
        if (!(await isDictReady())) return null;

        let out = null;
        const direct = await dictGet(phrase);
        if (direct) {
            out = { text: direct, kind: 'exact' };
        } else {
            const base = aNotABase(phrase);
            if (base) {
                const g = await dictGet(base);
                if (g) out = { text: g, kind: 'anota', base };
            }
        }
        meaningCache.set(phrase, out);
        return out;
    }

    // =====================================================================
    // Download chapter as markdown
    // =====================================================================

    // Ad / anti-copy lines the source site injects into the chapter. A line
    // matching LINE is dropped whole; INLINE matches are cut out of a line.
    const CHAPTER_JUNK_LINE = [
        /^Đọc trên web để có chất lượng dịch cao/i,
        /UUKANSHU.*Hoan nghênh/i,
        /UU看书.*欢迎/,
        /欢迎广大书友光临阅读/,
    ];
    const CHAPTER_JUNK_INLINE = [
        /\s*(?:[\w-]+\.)*uukanshu\.com\s*/gi,
        /\s*UU(?:KANSHU)?\s*看书\s*/gi,
        /\s*UUKANSHU\s*(?:đọc sách)?\s*/gi,
    ];

    // `joiner` replaces a cut: a space for Vietnamese, nothing for Chinese.
    function stripChapterJunk(text, joiner) {
        return text
            .split('\n')
            .filter(line => !CHAPTER_JUNK_LINE.some(re => re.test(line.trim())))
            .map(line => CHAPTER_JUNK_INLINE.reduce((s, re) => s.replace(re, joiner), line))
            // Cutting "…, UUKANSHU đọc sách www… người" leaves ",  người".
            .map(line => line.replace(/[ \t ]+/g, ' ').replace(/ ([,.!?，。！？])/g, '$1').trim())
            .join('\n')
            .replace(/\n{3,}/g, '\n\n')
            .trim();
    }

    // The site adds a hidden decoy .contentbox ("Đọc trên web…") — skip
    // any box, or element inside one, that isn't rendered.
    const isHidden = el => getComputedStyle(el).display === 'none';

    /**
     * Walk the visible .contentbox elements and build text from them.
     * `token(i)` gives the text for one <i> segment, `sep(s)` normalizes
     * the text nodes between segments; <br> is a newline. Site-inserted
     * filler segments (exran*, no `v` dictionary attribute) are handled
     * as separator text. The "@Bạn đang đọc bản lưu…" banner line is
     * dropped, then ads are stripped.
     */
    function walkChapter(token, sep, joiner) {
        const boxes = [...document.querySelectorAll('.contentbox')].filter(b => !isHidden(b));
        const parts = [];
        boxes.forEach(box => {
            let out = '';
            const walk = node => {
                node.childNodes.forEach(n => {
                    if (n.nodeType === Node.TEXT_NODE) {
                        out += sep(n.textContent);
                    } else if (n.nodeType === Node.ELEMENT_NODE) {
                        if (n.tagName === 'BR') out += '\n';
                        else if (n.tagName === 'SCRIPT' || n.tagName === 'STYLE') return;
                        else if (n.tagName === 'I') {
                            out += n.hasAttribute('v') ? token(n) : sep(n.textContent);
                        }
                        else if (!isHidden(n)) walk(n);
                    }
                });
            };
            walk(box);
            const lines = out.split('\n').map(l => l.trim());
            if (lines[0] && lines[0].startsWith('@')) lines.shift();
            const text = stripChapterJunk(lines.join('\n'), joiner);
            if (text) parts.push(text);
        });
        return parts.join('\n\n');
    }

    /**
     * The chapter exactly as it reads on screen — the mix of Vietnamese
     * tokens and kept Chinese phrases — as plain text. The site blocks
     * selection/copy, so this reads the DOM. The markup indents each <i>
     * onto its own source line, so inline whitespace collapses to single
     * spaces and only <br> starts a new line.
     */
    function chapterPlainText() {
        const flat = s => s.replace(/\s+/g, ' ');
        return walkChapter(i => flat(i.textContent), flat, ' ');
    }

    /**
     * The raw Chinese source, rebuilt from each segment's `t` attribute.
     * The Vietnamese separators between segments carry the converted
     * punctuation (", " for ，), so map it back to full-width and drop
     * the spaces the conversion added.
     */
    function chapterChineseText() {
        const sep = s => s
            .replace(/\s+/g, '')
            .replace(/\.{3,}/g, '……')
            // Keep dots inside a word (a URL the junk filter still has to match).
            .replace(/,/g, '，').replace(/\.(?!\w)/g, '。')
            .replace(/\?/g, '？').replace(/!/g, '！')
            .replace(/:/g, '：').replace(/;/g, '；');
        return walkChapter(i => (i.getAttribute('t') || '').trim(), sep, '');
    }

    function chapterTitle() {
        const el = document.getElementById('bookchapnameholder');
        return el ? el.textContent.replace(/\s+/g, ' ').trim() : '';
    }

    // Parse a Chinese numeral (二, 十二, 一百零五, 两千…) into an integer, or NaN.
    function parseChineseNumeral(s) {
        const digits = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
        const units = { 十: 10, 百: 100, 千: 1000, 万: 10000 };
        let total = 0, section = 0, num = 0, seen = false;
        for (const ch of s) {
            if (ch in digits) { num = digits[ch]; seen = true; }
            else if (ch === '万') { total += (section + num) * 10000; section = 0; num = 0; seen = true; }
            else if (ch in units) { section += (num || 1) * units[ch]; num = 0; seen = true; }
            else return NaN;
        }
        return seen ? total + section + num : NaN;
    }

    // Vietnamese number words, as the converter renders 一, 二, 二十五…
    const VI_NUMERAL = {
        'không': 0, 'linh': 0, 'lẻ': 0, 'một': 1, 'mốt': 1, 'hai': 2, 'ba': 3, 'bốn': 4, 'tư': 4,
        'năm': 5, 'lăm': 5, 'sáu': 6, 'bảy': 7, 'bẩy': 7, 'tám': 8, 'chín': 9,
        'mười': 'ten', 'mươi': 'tens', 'trăm': 100, 'nghìn': 1000, 'ngàn': 1000, 'vạn': 10000,
    };

    /** Parse Vietnamese number words (["hai","mươi","lăm"] → 25), or NaN. */
    function parseVietnameseNumeral(words) {
        let total = 0, section = 0, num = 0;
        for (const w of words) {
            const v = VI_NUMERAL[w];
            if (v === undefined) return NaN;
            if (v === 'ten') { section += 10; num = 0; }
            else if (v === 'tens') { section += (num || 1) * 10; num = 0; }
            else if (v === 100) { section += (num || 1) * 100; num = 0; }
            else if (v >= 1000) { total += (section + num || 1) * v; section = 0; num = 0; }
            else num = v;
        }
        return total + section + num;
    }

    /**
     * Leading number words, when the title proper follows capitalized —
     * "Hai Bắt đầu…" (二 开局…) but not "Hai người…". NaN if none.
     */
    function leadingVietnameseNumeral(title) {
        const words = title.normalize('NFC').trim().split(/\s+/);
        let k = 0;
        while (k < words.length && VI_NUMERAL[words[k].toLowerCase()] !== undefined) k++;
        if (!k) return NaN;
        const next = words[k];
        if (next !== undefined && !/^[\p{Lu}\d\p{P}]/u.test(next)) return NaN;
        return parseVietnameseNumeral(words.slice(0, k).map(w => w.toLowerCase()));
    }

    /**
     * Chapter number from the title: "Thứ 2 chương …" (the site's
     * converted 第2章), "Chương 2", a raw 第2章 / 第二章, a bare leading
     * "005 …", or leading number words "Hai Bắt đầu …". null if none.
     */
    function chapterNumber(title) {
        const m = title.match(/thứ\s*(\d+)\s*chương/i)
            || title.match(/chương\s*(\d+)/i)
            || title.match(/第\s*(\d+)\s*[章节回]/);
        if (m) return parseInt(m[1], 10);
        const zh = title.match(/第\s*([零〇一二两三四五六七八九十百千万]+)\s*[章节回]/);
        if (zh) {
            const n = parseChineseNumeral(zh[1]);
            if (!isNaN(n)) return n;
        }
        const viThu = title.match(/thứ\s+([^\d]+?)\s+chương/i);
        if (viThu) {
            const n = parseVietnameseNumeral(viThu[1].normalize('NFC').toLowerCase().split(/\s+/));
            if (!isNaN(n)) return n;
        }
        const lead = title.match(/^\s*(\d{1,5})(?!\d)(?:\s|[.:、,，)\]-]|$)/);
        if (lead) return parseInt(lead[1], 10);
        const vi = leadingVietnameseNumeral(title);
        if (!isNaN(vi) && vi > 0) return vi;
        return null;
    }

    function downloadChapterMarkdown() {
        const text = chapterPlainText();
        if (!text) {
            showNotification('Không tìm thấy nội dung chương trên trang', 'error');
            return;
        }
        const title = chapterTitle();
        const num = chapterNumber(title);
        // Fall back to the chapter id in the URL (/truyen/host/1/book/chap/).
        const chapId = window.location.pathname.split('/').filter(Boolean).pop() || 'chapter';
        const filename = num != null
            ? `ch${String(num).padStart(3, '0')}.md`
            : `ch-${chapId}.md`;
        // Single newlines are <br> line breaks in the chapter — make each one
        // its own markdown paragraph so they don't get merged on render.
        const paras = s => s.replace(/\n+/g, '\n\n');
        const zh = chapterChineseText();
        const md = (title ? `# ${title}\n\n` : '') + paras(text) + '\n'
            + (zh ? `\n---\n\n## 原文\n\n${paras(zh)}\n` : '');

        const url = URL.createObjectURL(new Blob([md], { type: 'text/markdown;charset=utf-8' }));
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        showNotification(`Đã tải ${filename} (${text.length.toLocaleString()} ký tự)`, 'success');
    }

    // =====================================================================
    // Export reading history (for the webnovel recommender project)
    // =====================================================================

    /**
     * Download this origin's reading history — the same JSON the site's own
     * "Tải xuống lịch sử đọc và name" produces ({tusach, name}), plus a meta
     * block. The site's button builds a data: URL, which iPhone Safari
     * won't download at ~650 KB; a Blob URL (as for chapters) works.
     * localStorage is per origin, so run it once on each domain you read on.
     */
    let exportWithoutLog = false; // the log could not be read; the next tap exports anyway

    async function exportReadingHistory() {
        const btn = panelEl.querySelector('#stv-export-history-btn');
        // The log normally comes from the cache filled when the panel opened.
        // If it isn't there, load it and ask for a second tap: iOS only
        // allows a download inside a tap, and that has expired after a wait.
        if (!readlogCache && !exportWithoutLog) {
            btn.disabled = true;
            btn.textContent = 'Đang đọc nhật ký…';
            try {
                await readlogPrefetch();
                btn.textContent = 'Bấm lại để tải về';
                showNotification('Đã đọc xong nhật ký — bấm lại để tải về', 'info');
            } catch (e) {
                exportWithoutLog = true;
                btn.textContent = 'Bấm lại để tải (thiếu nhật ký)';
                reportError('Đọc nhật ký đọc thất bại. Tải lại trang rồi thử lại, hoặc bấm lại để tải bản thiếu nhật ký', e);
            } finally {
                btn.disabled = false;
            }
            return;
        }
        try {
            const now = new Date();
            const logMissing = !readlogCache;
            exportWithoutLog = false;
            btn.textContent = 'Xuất lịch sử đọc';
            readlogFlush();
            const log = readlogMergeCurrent(readlogCache || []);
            const data = {
                name: {},
                meta: { origin: location.host, exportedAt: now.toISOString(), ua: navigator.userAgent },
                readlog: log,
            };
            const ts = localStorage.getItem('tusach');
            if (ts) data.tusach = ts;
            // Per-book name dictionaries are keyed host+bookId, e.g. "qidian1051124128".
            for (let i = 0; i < localStorage.length; i++) {
                const k = localStorage.key(i);
                if (k !== 'tusach' && /^[a-z0-9]+?\d{3,}$/i.test(k)) data.name[k] = localStorage.getItem(k);
            }
            const count = ts ? ts.split('~/~').filter(Boolean).length : 0;
            const device = /iPhone|iPad/.test(navigator.userAgent) ? 'iphone' : 'pc';
            const filename = `dulieu-${device}-${location.host}-${now.toISOString().slice(0, 10)}.txt`;

            const url = URL.createObjectURL(new Blob([JSON.stringify(data)], { type: 'text/plain;charset=utf-8' }));
            const a = document.createElement('a');
            a.href = url;
            a.download = filename;
            document.body.appendChild(a);
            a.click();
            a.remove();
            // Safari asks before downloading and reads the blob only after
            // the answer; revoking it sooner leaves the download stuck.
            setTimeout(() => URL.revokeObjectURL(url), 5 * 60000);
            showNotification(`${logMissing ? 'THIẾU NHẬT KÝ ĐỌC. ' : ''}Đã xuất ${count.toLocaleString()} truyện, ${Object.keys(data.name).length} name, ${log.length.toLocaleString()} lượt đọc → ${filename}`, logMissing ? 'error' : 'success');
        } catch (e) {
            reportError('Xuất lịch sử đọc thất bại', e);
        }
    }

    // =====================================================================
    // Reading log — HOW I read, for the recommender (the site only keeps
    // "last chapter reached"). One record per visit:
    //   read: a chapter page — time on it, how far down the chapter I got,
    //         its length in Chinese characters, where I came from.
    //         Sequences of these show skimming, skipping ahead, rereads,
    //         binges and the exact point a book lost me.
    //   view: a book's info page — dwell time and the book's metadata.
    //         Looking at a synopsis and not starting is a rejection signal.
    // Time is kept three ways: `active` (visible AND touched in the last
    // READLOG_IDLE_MS: reading), `seen` (visible at all) and `listen` (the
    // site's text-to-speech playing, screen on or off).
    // Records live in their own IndexedDB (never localStorage: the site
    // fills that quota) and are saved every READLOG_FLUSH_MS, on chapter
    // change and when the page is hidden. The current record is also
    // mirrored, synchronously, into sessionStorage on every tick: iOS often
    // drops an IndexedDB write made while the page is being left, so the
    // next page load re-saves the mirror. Exported with "Xuất lịch sử đọc".
    //
    // v2 (2.22): the chapter box is found by its `cid` (the site renames
    // #maincontent to #cld-<book>-<chap> once the text loads, which left
    // zh/depth at 0 in v1); a reload of the same chapter (the site's "tap to
    // load" placeholder reloads the page) continues the same record; one
    // failed write no longer stops logging for the rest of the page.
    // =====================================================================

    const READLOG_IDB = 'STV_READLOG_IDB';
    const READLOG_STORE = 'events';
    const READLOG_VERSION = 2;
    const READLOG_TICK_MS = 5000;
    // No scroll/tap/key for this long = put down, not reading. Generous:
    // a long screen of text on a phone can take a minute or two.
    const READLOG_IDLE_MS = 120000;
    const READLOG_FLUSH_MS = 15000;
    // Back after this long on the same chapter = a new session (new record).
    const READLOG_SESSION_GAP_MS = 10 * 60000;
    // Timers are throttled when the screen is off; a TTS tick may be late.
    const READLOG_LISTEN_CAP_MS = 60000;
    const READLOG_OPEN_TIMEOUT_MS = 5000;
    const READLOG_TX_TIMEOUT_MS = 10000;
    const READLOG_PENDING_KEY = 'STV_READLOG_PENDING';
    const READLOG_OUTBOX_KEY = 'STV_READLOG_OUTBOX';

    let readlogIdbPromise = null;
    let readlogCache = null;      // all stored records, prefetched when the panel opens
    const readlogSaved = new Map();   // records flushed during this page load (may postdate the cache)
    const readlogUnsaved = new Map(); // flushed copies whose IndexedDB write has not succeeded yet
    const readlog = {
        cur: null, path: null, lastInteract: 0, lastTick: 0, lastFlush: 0, dirty: false,
        pending: null,      // the previous page's record, from sessionStorage
        failures: 0,        // consecutive failed writes (reported once at 3)
        tickErrorShown: false,
    };

    /**
     * setTimeout for "the database never answered". iOS freezes background
     * pages, and an overdue timer fires on waking before the database gets
     * to reply, so a timer that is far too late waits once more.
     */
    function readlogDeadline(ms, fn) {
        let timer;
        const arm = () => {
            const due = Date.now() + ms;
            timer = setTimeout(() => { if (Date.now() - due > 2000) arm(); else fn(); }, ms);
        };
        arm();
        return () => clearTimeout(timer);
    }

    function openReadlogIdb() {
        if (readlogIdbPromise) return readlogIdbPromise;
        const p = new Promise((resolve, reject) => {
            let req;
            try {
                req = indexedDB.open(READLOG_IDB, 1);
            } catch (e) { reject(e); return; }
            // iOS sometimes never answers an open; give up and retry later.
            const done = readlogDeadline(READLOG_OPEN_TIMEOUT_MS, () => reject(new Error('IndexedDB open timed out')));
            req.onupgradeneeded = () => {
                const idb = req.result;
                if (!idb.objectStoreNames.contains(READLOG_STORE)) {
                    idb.createObjectStore(READLOG_STORE, { keyPath: 'id' });
                }
            };
            req.onsuccess = () => {
                done();
                const idb = req.result;
                // Same iOS "database is closing" handling as the learning DB.
                idb.onclose = () => { if (readlogIdbPromise === p) readlogIdbPromise = null; };
                idb.onversionchange = () => {
                    try { idb.close(); } catch (e) { /* ignore */ }
                    if (readlogIdbPromise === p) readlogIdbPromise = null;
                };
                resolve(idb);
            };
            req.onerror = () => { done(); reject(req.error); };
        });
        p.catch(() => { if (readlogIdbPromise === p) readlogIdbPromise = null; });
        readlogIdbPromise = p;
        return p;
    }

    function withReadlogIdb(fn) {
        return openReadlogIdb().then(fn).catch(e => {
            // A connection iOS closed under us: reopen once and retry.
            readlogIdbPromise = null;
            return openReadlogIdb().then(fn);
        });
    }

    /**
     * iOS can also leave a transaction unanswered on a connection that
     * looks open. Abort it and drop the connection so the retry in
     * withReadlogIdb starts fresh, instead of waiting forever.
     */
    function readlogTxTimeout(idb, tx, reject) {
        return readlogDeadline(READLOG_TX_TIMEOUT_MS, () => {
            reject(new Error('IndexedDB transaction timed out'));
            readlogIdbPromise = null; // never hand out the connection closed here
            try { tx.abort(); } catch (e) { /* already finished */ }
            try { idb.close(); } catch (e) { /* ignore */ }
        });
    }

    function readlogPutAll(recs) {
        return withReadlogIdb(idb => new Promise((resolve, reject) => {
            const tx = idb.transaction(READLOG_STORE, 'readwrite');
            const done = readlogTxTimeout(idb, tx, reject);
            const store = tx.objectStore(READLOG_STORE);
            recs.forEach(rec => store.put(rec));
            tx.oncomplete = () => { done(); resolve(); };
            tx.onerror = () => { done(); reject(tx.error); };
            tx.onabort = () => { done(); reject(tx.error || new Error('tx aborted')); };
        }));
    }

    function readlogGetAll() {
        return withReadlogIdb(idb => new Promise((resolve, reject) => {
            const tx = idb.transaction(READLOG_STORE, 'readonly');
            const done = readlogTxTimeout(idb, tx, reject);
            const req = tx.objectStore(READLOG_STORE).getAll();
            req.onsuccess = () => { done(); resolve(req.result || []); };
            req.onerror = () => { done(); reject(req.error); };
            tx.onabort = () => { done(); reject(tx.error || new Error('tx aborted')); };
        }));
    }

    let readlogPrefetching = null;

    /** Refresh readlogCache (called when the panel opens); joins a load already running. */
    function readlogPrefetch() {
        if (!readlogPrefetching) {
            readlogPrefetching = readlogGetAll()
                .then(all => { readlogCache = all; })
                .finally(() => { readlogPrefetching = null; });
        }
        return readlogPrefetching;
    }

    /** Anything worth keeping: read, looked at, or listened to. */
    function readlogHasTime(rec) {
        return !!rec && ((rec.active || 0) > 0 || (rec.seen || 0) > 0 || (rec.listen || 0) > 0);
    }

    /** Stored records + the in-memory current one (newest copy wins). */
    function readlogMergeCurrent(records) {
        const byId = new Map(records.map(r => [r.id, r]));
        if (readlog.pending) byId.set(readlog.pending.id, readlog.pending);
        readlogSaved.forEach((r, id) => byId.set(id, r));
        if (readlogHasTime(readlog.cur)) byId.set(readlog.cur.id, Object.assign({}, readlog.cur));
        return [...byId.values()].sort((a, b) => a.start - b.start);
    }

    /** /truyen/<host>/1/<book>/[<chapter>/] → {host, book, chap|null}. */
    function parseReaderPath(pathname) {
        const p = pathname.split('/').filter(Boolean);
        if (p[0] !== 'truyen' || p.length < 4) return null;
        return { host: p[1], book: p[3], chap: p[4] || null };
    }

    /** Where this visit came from: previous chapter (in-page), referrer path, or external host. */
    function readlogReferrer(prev) {
        if (prev) return prev.chap ? `chap:${prev.chap}` : 'book';
        if (!document.referrer) return '';
        try {
            const r = new URL(document.referrer);
            return r.host === location.host ? r.pathname : `ext:${r.host}`;
        } catch (e) { return ''; }
    }

    /** How this page was opened: navigate | reload | back | tts (TTS auto-continue). */
    function readlogNavType() {
        if (/autocontinue/.test(location.hash)) return 'tts';
        try {
            const n = performance.getEntriesByType('navigation')[0];
            if (n) return n.type === 'back_forward' ? 'back' : n.type;
        } catch (e) { /* old WebKit */ }
        return '';
    }

    function readlogBookMeta() {
        const bi = window.bookinfo || {};
        const meta = p => (document.querySelector(`meta[property="${p}"]`) || {}).content || '';
        const t = document.title.match(/ - (\d+) chương$/);
        return {
            name_zh: (bi.name || '').trim(),
            author_zh: (bi.author || '').trim(),
            name_vi: (bi.namevi || meta('og:novel:book_name')).trim(),
            categories: meta('og:novel:category').trim(),
            status: meta('og:novel:status').trim(),
            chapters: t ? parseInt(t[1], 10) : null,
        };
    }

    function readlogStart(loc, prev, ref, nav) {
        const now = Date.now();
        // Same chapter as the record the previous page left (the site's
        // "tap to load" placeholder reloads the page; iOS reloads killed
        // tabs): continue that record instead of starting a second one.
        const p = readlog.pending;
        if (!prev && ref === undefined && p && p.book === loc.book && p.chap === loc.chap &&
            p.host === loc.host && now - p.end < READLOG_SESSION_GAP_MS) {
            readlog.pending = null;
            p.loads = (p.loads || 1) + 1;
            readlog.cur = p;
            readlog.dirty = true;
            return;
        }
        const rec = {
            id: now.toString(36) + '-' + Math.random().toString(36).slice(2, 8),
            v: READLOG_VERSION,
            type: loc.chap ? 'read' : 'view',
            origin: location.host,
            device: /iPhone|iPad/.test(navigator.userAgent) ? 'iphone' : 'pc',
            host: loc.host,
            book: loc.book,
            chap: loc.chap,
            start: now,
            end: now,
            active: 0,            // ms visible AND recently interacted with
            seen: 0,              // ms visible
            listen: 0,            // ms of the site's TTS speaking
            ref: ref !== undefined ? ref : readlogReferrer(prev),
            nav: nav || (prev ? 'inpage' : readlogNavType()),
            loads: 1,
        };
        if (loc.chap) Object.assign(rec, { title: '', num: null, zh: 0, depth: 0 });
        else Object.assign(rec, readlogBookMeta());
        readlog.cur = rec;
        readlog.dirty = false;
    }

    /** Synchronous copy of the current record that survives the page being torn down. */
    function readlogStash() {
        const rec = readlog.cur;
        if (!readlogHasTime(rec)) return;
        try { sessionStorage.setItem(READLOG_PENDING_KEY, JSON.stringify(rec)); } catch (e) { /* quota/private */ }
    }

    /**
     * Unsaved records, kept in sessionStorage too: while the database is
     * failing, a page change would otherwise lose everything read so far.
     */
    function readlogStashOutbox() {
        try {
            if (readlogUnsaved.size) {
                sessionStorage.setItem(READLOG_OUTBOX_KEY, JSON.stringify([...readlogUnsaved.values()]));
            } else {
                sessionStorage.removeItem(READLOG_OUTBOX_KEY);
            }
        } catch (e) { /* quota/private */ }
    }

    let readlogSaving = null;

    /**
     * Write everything unsaved. One write at a time: queueing more behind a
     * stuck one only makes them time out too. Rejects if the write failed;
     * the records stay in readlogUnsaved and the next flush retries.
     */
    function readlogSaveUnsaved() {
        if (readlogSaving) return readlogSaving;
        readlogSaving = (async () => {
            while (readlogUnsaved.size) {
                const batch = [...readlogUnsaved.values()];
                await readlogPutAll(batch);
                batch.forEach(r => { if (readlogUnsaved.get(r.id) === r) readlogUnsaved.delete(r.id); });
                readlogStashOutbox();
                readlog.failures = 0;
            }
        })().catch(e => {
            readlog.failures++;
            if (readlog.failures === 3) {
                reportError(`Lưu nhật ký đọc thất bại, đang giữ tạm ${readlogUnsaved.size} mục trong tab này (sẽ thử lại)`, e);
            }
            throw e;
        }).finally(() => { readlogSaving = null; });
        return readlogSaving;
    }

    function readlogPersist(copy) {
        readlogSaved.set(copy.id, copy);
        readlogUnsaved.set(copy.id, copy);
        readlogStashOutbox();
        return readlogSaveUnsaved();
    }

    function readlogFlush() {
        const rec = readlog.cur;
        readlog.lastFlush = Date.now();
        if (rec && readlog.dirty && readlogHasTime(rec)) {
            readlog.dirty = false;
            readlogStash();
            readlogPersist(Object.assign({}, rec)).catch(() => { /* reported, retried */ });
        } else {
            readlogSaveUnsaved().catch(() => { /* reported, retried */ });
        }
    }

    /** The element holding this record's chapter text, if it is on the page. */
    function readlogChapterBox(rec) {
        const esc = s => (window.CSS && CSS.escape) ? CSS.escape(s) : String(s).replace(/["\\]/g, '\\$&');
        return document.querySelector(`.contentbox[cid="${esc(rec.chap)}"]`)
            || document.getElementById(`cld-${rec.book}-${rec.chap}`)
            || document.getElementById('maincontent')
            || (typeof window.contentcontainer === 'string' && document.getElementById(window.contentcontainer))
            || null;
    }

    /** Chapter title, number, length and reading depth from the DOM. */
    function readlogMeasureChapter(rec) {
        const box = readlogChapterBox(rec);
        // Continuous-scroll mode appends chapters with a `chapname` and
        // leaves the header holding the first chapter's title.
        const holder = document.getElementById('bookchapnameholder');
        const title = ((box && box.getAttribute('chapname')) || (holder ? holder.textContent : ''))
            .replace(/\s+/g, ' ').trim();
        if (title && title !== '_') {
            rec.title = title;
            rec.num = chapterNumber(title);
        }
        if (!box) return;
        // Length in Chinese characters (the standard measure; ~2–4k per
        // chapter). Recounted until it settles — the site streams content.
        if ((rec.seen || 0) + (rec.listen || 0) < 90000 || !rec.zh) {
            let n = 0;
            box.querySelectorAll('i[t]').forEach(i => {
                const m = (i.getAttribute('t') || '').match(/[一-鿿]/g);
                if (m) n += m.length;
            });
            rec.zh = Math.max(rec.zh || 0, n);
        }
        if (rec.zh) {
            const r = box.getBoundingClientRect();
            if (r.height > 0) {
                const depth = Math.min(1, Math.max(0, (window.innerHeight - r.top) / r.height));
                rec.depth = Math.max(rec.depth || 0, Math.round(depth * 100) / 100);
            }
        }
    }

    /** The site's TTS (qtOnline.js `speaker`) or any speech/audio playing. */
    function readlogListening() {
        try { if (window.speaker && window.speaker.speaking) return true; } catch (e) { /* ignore */ }
        try {
            if (window.speechSynthesis && speechSynthesis.speaking && !speechSynthesis.paused) return true;
        } catch (e) { /* ignore */ }
        return false;
    }

    /** @param assumeVisible credit the last interval as visible (called as the page hides). */
    function readlogTick(assumeVisible) {
        try {
            const now = Date.now();
            const dt = Math.max(0, now - readlog.lastTick);
            readlog.lastTick = now;

            // A new URL is a new visit: full loads, "Chương sau" swift load
            // (pushState) and continuous-scroll mode (replaceState).
            if (location.pathname !== readlog.path) {
                const prev = readlog.cur;
                const first = readlog.path === null;
                readlogFlush();
                readlog.path = location.pathname;
                const loc = parseReaderPath(location.pathname);
                readlog.cur = null;
                if (loc) {
                    if (first) readlogStart(loc, null);
                    else readlogStart(loc, prev && prev.book === loc.book ? prev : null, undefined, 'inpage');
                }
            }
            const rec = readlog.cur;
            if (!rec) return;

            const visible = assumeVisible === true || document.visibilityState === 'visible';
            const listening = readlogListening();
            let changed = false;
            if (visible) {
                rec.seen = (rec.seen || 0) + Math.min(dt, READLOG_TICK_MS * 2);
                changed = true;
                if (now - readlog.lastInteract < READLOG_IDLE_MS) rec.active += Math.min(dt, READLOG_TICK_MS * 2);
            }
            if (listening) {
                rec.listen = (rec.listen || 0) + Math.min(dt, READLOG_LISTEN_CAP_MS);
                changed = true;
            }
            if (rec.type === 'read' && (visible || listening)) readlogMeasureChapter(rec);
            if (changed) {
                rec.end = now;
                readlog.dirty = true;
                readlogStash();
            }
            if (now - readlog.lastFlush >= READLOG_FLUSH_MS) readlogFlush();
        } catch (e) {
            // Report once, keep logging: one bad tick must not end the log.
            if (!readlog.tickErrorShown) { readlog.tickErrorShown = true; reportError('Nhật ký đọc lỗi', e); }
        }
    }

    /** Re-save the record the previous page left in sessionStorage. */
    function readlogRecoverPending() {
        try {
            JSON.parse(sessionStorage.getItem(READLOG_OUTBOX_KEY) || '[]').forEach(r => {
                readlogSaved.set(r.id, r);
                readlogUnsaved.set(r.id, r);
            });
        } catch (e) { /* unreadable outbox */ }
        if (readlogUnsaved.size) readlogSaveUnsaved().catch(() => { /* reported, retried */ });
        let p = null;
        try { p = JSON.parse(sessionStorage.getItem(READLOG_PENDING_KEY) || 'null'); } catch (e) { p = null; }
        if (!p || !p.id || !readlogHasTime(p)) return;
        readlog.pending = p;
        readlogPersist(Object.assign({}, p)).catch(() => { /* reported, retried */ });
    }

    function startReadingLog() {
        if (!window.indexedDB) return;
        const now = Date.now();
        readlog.lastTick = now;
        readlog.lastInteract = now; // opening the page counts as interaction
        readlogRecoverPending();
        const touch = () => { readlog.lastInteract = Date.now(); };
        ['scroll', 'touchstart', 'touchmove', 'keydown', 'mousedown', 'wheel'].forEach(ev =>
            window.addEventListener(ev, touch, { passive: true, capture: true }));
        let lastMove = 0;
        window.addEventListener('mousemove', () => {
            const t = Date.now();
            if (t - lastMove > 5000) { lastMove = t; touch(); }
        }, { passive: true });

        // Catch in-page URL changes at once rather than on the next tick,
        // so time is not credited to the wrong chapter.
        const soon = () => setTimeout(() => readlogTick(), 0);
        ['pushState', 'replaceState'].forEach(fn => {
            const orig = history[fn];
            if (typeof orig !== 'function') return;
            history[fn] = function () {
                const r = orig.apply(this, arguments);
                soon();
                return r;
            };
        });
        window.addEventListener('popstate', soon);

        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'hidden') {
                readlogTick(true);   // credit the time up to now
                readlogFlush();
                return;
            }
            // Back after a long break on the same page: a new session.
            const rec = readlog.cur;
            touch();
            readlog.lastTick = Date.now();
            if (rec && Date.now() - rec.end > READLOG_SESSION_GAP_MS) {
                readlogFlush();
                readlogStart({ host: rec.host, book: rec.book, chap: rec.chap }, null, 'resume', 'resume');
            }
        });
        window.addEventListener('pagehide', () => { readlogStash(); readlogFlush(); });
        // Restored from the back/forward cache: a new visit to this chapter.
        window.addEventListener('pageshow', e => {
            if (!e.persisted) return;
            touch();
            readlog.lastTick = Date.now();
            readlogFlush();
            const loc = parseReaderPath(location.pathname);
            readlog.path = location.pathname;
            readlog.cur = null;
            if (loc) readlogStart(loc, null, readlogReferrer(null), 'back');
        });

        readlogTick();
        setInterval(() => readlogTick(), READLOG_TICK_MS);
    }

    // =====================================================================
    // Quick feedback ("📝 Ghi") — WHY I like or quit a book, in one or two
    // taps. Implicit signals (time, depth, skipping) guess at that; a tag
    // says it. Stored as `note` records in the reading-log DB, so they are
    // exported with everything else.
    // =====================================================================

    // Edit freely — the recommender reads tags as plain strings.
    const NOTE_VERDICTS = ['Rất hay', 'Hay', 'Tạm', 'Chán', 'Rất dở'];   // 5 → 1
    const NOTE_TAGS = {
        good: ['Văn hay', 'Hài thật', 'Main thông minh', 'Thiết lập hay', 'Phụ hay',
               'Nhịp tốt', 'Ấm áp', 'Sáng tạo/nghề'],
        bad: ['Văn kém', 'AI viết', 'Hài nhạt', 'Não tàn', 'Ức chế', 'Câu chương',
              'Nhịp chậm', 'Sảng văn cũ', 'Ngược', 'Hậu cung', 'Quá nhiều nhân vật',
              'Càng về sau càng dở', 'Ngừng ra chương'],
    };

    let noteModalEl = null;
    let noteState = null;

    /**
     * Book name: the link above the chapter title, else the book page's
     * bookinfo, else this book's entry in the site's reading history. The
     * link holds a "_" placeholder until the chapter has loaded.
     */
    function noteBookName(loc) {
        const usable = s => (s = (s || '').replace(/\s+/g, ' ').trim()) && s !== '_' ? s : '';
        const holder = document.getElementById('bookchapnameholder');
        const link = holder && holder.previousElementSibling;
        const fromLink = link && link.tagName === 'A' ? usable(link.textContent) : '';
        if (fromLink) return fromLink;
        const fromInfo = usable((window.bookinfo || {}).namevi);
        if (fromInfo) return fromInfo;
        try {
            for (const raw of (localStorage.getItem('tusach') || '').split('~/~')) {
                if (!raw.includes(String(loc.book))) continue;
                const e = JSON.parse(raw);
                if (e.host === loc.host && String(e.id) === String(loc.book)) return usable(e.name);
            }
        } catch (e) { /* name is optional */ }
        return '';
    }

    function buildNoteModal() {
        if (noteModalEl) return noteModalEl;
        const style = document.createElement('style');
        style.textContent = `
            #stv-note-overlay {
                display: none; position: fixed; inset: 0; z-index: 10004;
                background: rgba(0,0,0,0.5); align-items: center; justify-content: center;
                padding: 12px; font-family: Arial, sans-serif;
            }
            #stv-note-modal {
                background: #FAFAFA; color: #212121; width: 100%; max-width: 460px;
                max-height: calc(100vh - 24px); overflow-y: auto; -webkit-overflow-scrolling: touch;
                overscroll-behavior: contain; border-radius: 10px; padding: 14px;
                box-shadow: 0 8px 32px rgba(0,0,0,0.4); font-size: 14px;
            }
            #stv-note-modal .stv-note-title { font-weight: bold; font-size: 15px; display: flex; justify-content: space-between; gap: 8px; }
            #stv-note-modal .stv-note-sub { color: #757575; font-size: 12px; margin: 2px 0 8px; }
            #stv-note-modal .stv-note-h { font-weight: bold; font-size: 12px; text-transform: uppercase; letter-spacing: 0.04em; color: #546E7A; margin: 10px 0 6px; }
            #stv-note-modal .stv-note-chips { display: flex; flex-wrap: wrap; gap: 6px; }
            #stv-note-modal .stv-note-chip {
                all: revert; font: 14px Arial, sans-serif; padding: 7px 11px; border-radius: 16px;
                border: 1px solid #B0BEC5; background: #fff; color: #263238; cursor: pointer;
            }
            #stv-note-modal .stv-note-chip.stv-on { background: #00897B; border-color: #00897B; color: #fff; }
            #stv-note-modal .stv-note-bad .stv-note-chip.stv-on { background: #C62828; border-color: #C62828; }
            #stv-note-modal textarea {
                all: revert; box-sizing: border-box; width: 100%; min-height: 64px; margin-top: 4px;
                font: 16px Arial, sans-serif; padding: 8px; border: 1px solid #B0BEC5; border-radius: 8px;
                background: #fff; color: #212121;
            }
            #stv-note-modal .stv-note-actions { display: flex; gap: 8px; margin-top: 12px; }
            #stv-note-modal .stv-note-actions button {
                all: revert; flex: 1; font: bold 15px Arial, sans-serif; padding: 10px; border: 0;
                border-radius: 8px; cursor: pointer; color: #fff; background: #00897B;
            }
            #stv-note-modal .stv-note-actions #stv-note-cancel { background: #90A4AE; }
            #stv-note-modal .stv-note-prev { font-size: 12px; color: #616161; margin-top: 10px; }
            #stv-note-modal .stv-note-prev div { padding: 3px 0; border-top: 1px solid #ECEFF1; }
        `;
        document.head.appendChild(style);

        const chips = (list, group) => list.map(t =>
            `<button type="button" class="stv-note-chip" data-group="${group}" data-v="${dbgEsc(t)}">${dbgEsc(t)}</button>`).join('');
        noteModalEl = document.createElement('div');
        noteModalEl.id = 'stv-note-overlay';
        noteModalEl.innerHTML = `
            <div id="stv-note-modal" role="dialog" aria-label="Ghi chú truyện">
                <div class="stv-note-title"><span id="stv-note-book"></span><span id="stv-note-x" style="cursor:pointer;color:#757575">✕</span></div>
                <div class="stv-note-sub" id="stv-note-chap"></div>
                <div class="stv-note-h">Đánh giá</div>
                <div class="stv-note-chips">${chips(NOTE_VERDICTS, 'verdict')}</div>
                <div class="stv-note-chips" style="margin-top:6px">${chips(['Bỏ truyện', 'Đọc lại'], 'flag')}</div>
                <div class="stv-note-h">Điểm cộng</div>
                <div class="stv-note-chips">${chips(NOTE_TAGS.good, 'tag')}</div>
                <div class="stv-note-h">Điểm trừ</div>
                <div class="stv-note-chips stv-note-bad">${chips(NOTE_TAGS.bad, 'tag')}</div>
                <div class="stv-note-h">Ghi chú</div>
                <textarea id="stv-note-text" placeholder="Vì sao? (không bắt buộc)"></textarea>
                <div class="stv-note-actions">
                    <button type="button" id="stv-note-cancel">Huỷ</button>
                    <button type="button" id="stv-note-save">Lưu</button>
                </div>
                <div class="stv-note-prev" id="stv-note-prev"></div>
            </div>`;
        document.body.appendChild(noteModalEl);

        noteModalEl.addEventListener('click', e => {
            if (e.target === noteModalEl) { closeNoteModal(); return; }
            const chip = e.target.closest('.stv-note-chip');
            if (!chip || !noteState) return;
            const v = chip.dataset.v;
            if (chip.dataset.group === 'verdict') {
                // Single choice; tapping the chosen one clears it.
                noteState.verdict = noteState.verdict === v ? null : v;
                noteModalEl.querySelectorAll('[data-group="verdict"]').forEach(c =>
                    c.classList.toggle('stv-on', c.dataset.v === noteState.verdict));
            } else {
                const set = chip.dataset.group === 'flag' ? noteState.flags : noteState.tags;
                if (set.has(v)) set.delete(v); else set.add(v);
                chip.classList.toggle('stv-on', set.has(v));
            }
        });
        noteModalEl.querySelector('#stv-note-x').addEventListener('click', closeNoteModal);
        noteModalEl.querySelector('#stv-note-cancel').addEventListener('click', closeNoteModal);
        noteModalEl.querySelector('#stv-note-save').addEventListener('click', saveNote);
        document.addEventListener('keydown', e => {
            if (e.key === 'Escape' && noteModalEl.style.display === 'flex') closeNoteModal();
        });
        return noteModalEl;
    }

    function openNoteModal() {
        const loc = parseReaderPath(location.pathname);
        if (!loc) { showNotification('Mở trang truyện hoặc chương để ghi chú', 'error'); return; }
        const modal = buildNoteModal();
        const holder = document.getElementById('bookchapnameholder');
        const chapTitle = loc.chap && holder ? holder.textContent.replace(/\s+/g, ' ').trim() : '';
        noteState = { loc, bookName: noteBookName(loc),chapTitle: chapTitle === '_' ? '' : chapTitle,
                      verdict: null, flags: new Set(), tags: new Set() };
        modal.querySelector('#stv-note-book').textContent = noteState.bookName || `${loc.host} ${loc.book}`;
        modal.querySelector('#stv-note-chap').textContent = noteState.chapTitle || (loc.chap ? `Chương ${loc.chap}` : 'Trang giới thiệu truyện');
        modal.querySelectorAll('.stv-note-chip').forEach(c => c.classList.remove('stv-on'));
        modal.querySelector('#stv-note-text').value = '';
        modal.style.display = 'flex';

        // Earlier notes on this book, for context.
        const prevEl = modal.querySelector('#stv-note-prev');
        prevEl.innerHTML = '';
        readlogGetAll().then(all => {
            const mine = readlogMergeCurrent(all).filter(r =>
                r.type === 'note' && r.host === loc.host && String(r.book) === String(loc.book));
            if (!mine.length) return;
            prevEl.innerHTML = '<b>Ghi chú trước</b>' + mine.slice(-5).reverse().map(r =>
                `<div>${dbgEsc(new Date(r.start).toLocaleDateString('vi-VN'))}${r.num ? ` · ch.${r.num}` : ''} · ` +
                dbgEsc([r.verdict, ...(r.flags || []), ...(r.tags || [])].filter(Boolean).join(', ')) +
                (r.text ? ` — ${dbgEsc(r.text)}` : '') + '</div>').join('');
        }).catch(() => { /* context only */ });
    }

    function closeNoteModal() {
        if (noteModalEl) noteModalEl.style.display = 'none';
        noteState = null;
    }

    function saveNote() {
        const st = noteState;
        if (!st) return;
        const text = noteModalEl.querySelector('#stv-note-text').value.trim();
        if (!st.verdict && !st.flags.size && !st.tags.size && !text) {
            showNotification('Chọn ít nhất một đánh giá, thẻ hoặc ghi chú', 'error');
            return;
        }
        const now = Date.now();
        const rec = {
            id: now.toString(36) + '-' + Math.random().toString(36).slice(2, 8),
            v: 1,
            type: 'note',
            origin: location.host,
            device: /iPhone|iPad/.test(navigator.userAgent) ? 'iphone' : 'pc',
            host: st.loc.host,
            book: st.loc.book,
            chap: st.loc.chap,
            num: st.chapTitle ? chapterNumber(st.chapTitle) : null,
            title: st.chapTitle,
            book_name: st.bookName,
            start: now,
            end: now,
            verdict: st.verdict,
            flags: [...st.flags],     // "Bỏ truyện" (dropping it here), "Đọc lại" (rereading)
            tags: [...st.tags],
            text,
        };
        readlogPersist(rec).then(() => {
            showNotification('Đã lưu ghi chú', 'success');
        }).catch(e => reportError('Chưa lưu được ghi chú, đang giữ tạm trong tab này (sẽ thử lại)', e));
        closeNoteModal();
    }

    function addNoteButton() {
        const button = document.createElement('button');
        button.textContent = '📝 Ghi';
        styleBarButton(button, '#8D6E63', '#6D4C41');
        button.addEventListener('click', openNoteModal);
        ensureButtonBar().appendChild(button);
    }

    // =====================================================================
    // Control panel
    // =====================================================================

    let panelEl = null;

    function buildPanel() {
        if (panelEl) return panelEl;
        const db = loadDB();
        const storyKey = getLocalStorageKeyFromURL();
        const storyDisabled = storyKey && db.settings.disabledStories.includes(storyKey);

        panelEl = document.createElement('div');
        panelEl.id = 'stv-learn-panel';
        panelEl.innerHTML = `
            <div class="stv-panel-title">Học tiếng Trung 学中文
                <span id="stv-panel-close" title="Đóng">✕</span>
            </div>
            <label class="stv-panel-row">
                Số cụm đang học hiển thị: <b id="stv-budget-value">${db.settings.budget}</b>
                <input type="range" id="stv-budget-slider" min="0" max="60" step="1" value="${db.settings.budget}">
            </label>
            <div class="stv-panel-row" id="stv-panel-stats"></div>
            <div class="stv-panel-row stv-manual-row">
                <input type="text" id="stv-manual-input" placeholder="Thêm chữ/cụm Trung..." autocomplete="off">
                <button id="stv-manual-btn" title="Thêm vào DB học">Thêm</button>
            </div>
            <label class="stv-panel-row">
                <input type="checkbox" id="stv-known-toggle" ${db.settings.showKnown ? 'checked' : ''}>
                Hiện cụm đã thuộc
            </label>
            <label class="stv-panel-row">
                <input type="checkbox" id="stv-story-toggle" ${storyDisabled ? '' : 'checked'}>
                Bật học cho truyện này
            </label>
            <label class="stv-panel-row">
                <input type="checkbox" id="stv-auto-toggle" ${db.settings.autoApply ? 'checked' : ''}>
                Tự động áp dụng (thử nghiệm)
            </label>
            <div class="stv-panel-row stv-panel-buttons">
                <button id="stv-apply-btn" title="Chọn cụm theo budget cho chương này và lưu vào kho — tải lại trang để hiển thị">Áp dụng</button>
                <button id="stv-copytext-btn" title="Tải nội dung chương đang đọc thành file markdown (vd. ch001.md)">Tải chương (.md)</button>
            </div>
            <div class="stv-panel-row stv-panel-buttons">
                <button id="stv-export-history-btn" title="Tải lịch sử đọc + name của tên miền này (cho dự án gợi ý truyện)">Xuất lịch sử đọc</button>
            </div>
            <div class="stv-panel-row" id="stv-dict-row">
                <span id="stv-dict-status">Từ điển: …</span>
                <button id="stv-dict-btn" style="display:none;">Tải từ điển (~25MB)</button>
            </div>
            <div class="stv-panel-row" id="stv-chapter-overview"></div>
            <div class="stv-panel-row" id="stv-debug-row"></div>
            <div class="stv-panel-hint">Bấm <b>Áp dụng</b> để chọn cụm cho chương này — nếu chưa hiện, thử nút <b>Chạy</b> rồi tải lại trang (F5). Mệt thì kéo slider xuống.</div>
        `;
        document.body.appendChild(panelEl);

        const slider = panelEl.querySelector('#stv-budget-slider');
        slider.addEventListener('input', () => {
            panelEl.querySelector('#stv-budget-value').textContent = slider.value;
        });
        slider.addEventListener('change', () => {
            const db2 = loadDB();
            db2.settings.budget = parseInt(slider.value, 10);
            saveDB(db2);
            showNotification(`Budget: ${slider.value} cụm — bấm Áp dụng để áp ngay`, 'info');
            updatePanelStats();
        });

        const manualInput = panelEl.querySelector('#stv-manual-input');
        const submitManual = () => {
            const value = manualInput.value.trim();
            if (!value) return;
            const result = learnAddPhrase(value);
            if (result === 'error') return; // saveDB already told the user
            manualInput.value = '';
            // Materialize the explicit add into this story right away and
            // re-render so it shows immediately — unless the phrase is a
            // name here: the Vietnamese name stays.
            const isName = storyNameSet(getLocalStorageKeyFromURL()).has(value);
            let shownNow = false;
            if (result === 'added' && isMaterializable(value) && !isName) {
                appendSelfEntryToStory(value);
                shownNow = siteReRender();
            }
            updatePanelStats();
            refreshNewHighlight();
            const singleNote = !isMaterializable(value) ? ' (1 ký tự: chỉ nhận diện, không hiển thị)' : '';
            showNotification(result === 'added'
                ? (isName
                    ? `Đã thêm "${value}" vào DB — nhưng đang là name tiếng Việt trong truyện này nên giữ nguyên`
                    : `Đã thêm "${value}"${singleNote}${shownNow ? ' — nếu chưa hiện, tải lại trang (F5)' : ' — tải lại trang để hiển thị'}`)
                : `"${value}" đã có trong kho`, result === 'added' ? 'success' : 'info');
        };
        panelEl.querySelector('#stv-manual-btn').addEventListener('click', submitManual);
        manualInput.addEventListener('keydown', e => {
            if (e.key === 'Enter') { e.preventDefault(); submitManual(); }
        });

        panelEl.querySelector('#stv-known-toggle').addEventListener('change', e => {
            const db2 = loadDB();
            db2.settings.showKnown = e.target.checked;
            saveDB(db2);
            showNotification(e.target.checked
                ? 'Cụm đã thuộc sẽ hiển thị — bấm Áp dụng để áp ngay'
                : 'Ẩn cụm đã thuộc (slider 0 = tắt hẳn) — bấm Áp dụng để áp ngay', 'info');
            updatePanelStats();
        });

        panelEl.querySelector('#stv-story-toggle').addEventListener('change', e => {
            const key = getLocalStorageKeyFromURL();
            if (!key) return;
            const db2 = loadDB();
            const list = db2.settings.disabledStories;
            if (e.target.checked) {
                db2.settings.disabledStories = list.filter(k => k !== key);
            } else if (!list.includes(key)) {
                list.push(key);
                // Strip the materialized $X=X entries from this story so the
                // Chinese actually disappears (from the next chapter load).
                // Manual single-char keeps and real translations stay.
                const entries = parseStorageEntries(localStorage.getItem(key));
                const keep = entries.filter(en =>
                    !en.isSelf || (en.left && !isMaterializable(en.left))
                );
                localStorage.setItem(key, keep.length ? keep.map(en => en.raw).join('~//~') + '~//~' : '');
            }
            saveDB(db2);
            showNotification(e.target.checked
                ? 'Bật học cho truyện này — bấm Áp dụng để chọn cụm'
                : 'Tắt học cho truyện này — chữ Trung sẽ biến mất sau khi tải lại', 'info');
        });

        panelEl.querySelector('#stv-auto-toggle').addEventListener('change', e => {
            const db2 = loadDB();
            db2.settings.autoApply = e.target.checked;
            saveDB(db2);
            showNotification(e.target.checked
                ? 'Tự động áp dụng BẬT (thử nghiệm) — cụm được chọn sau khi chương tải xong'
                : 'Tự động áp dụng TẮT — dùng nút Áp dụng', 'info');
        });

        panelEl.querySelector('#stv-panel-close').addEventListener('click', togglePanel);
        panelEl.querySelector('#stv-apply-btn').addEventListener('click', applyBudgetNow);
        panelEl.querySelector('#stv-copytext-btn').addEventListener('click', downloadChapterMarkdown);
        panelEl.querySelector('#stv-export-history-btn').addEventListener('click', exportReadingHistory);

        panelEl.querySelector('#stv-dict-btn').addEventListener('click', async () => {
            const btn = panelEl.querySelector('#stv-dict-btn');
            btn.disabled = true;
            btn.textContent = 'Đang tải…';
            await downloadDict();
            updateDictStatus();
        });
        updateDictStatus();

        // Chapter overview: tap a phrase chip to scroll to its first
        // occurrence and flash it.
        panelEl.querySelector('#stv-chapter-overview').addEventListener('click', e => {
            const chip = e.target.closest('.stv-chip');
            if (!chip) return;
            const phrase = chip.dataset.phrase;
            // Annotation stamps the full phrase on every segment of a run,
            // so this finds multi-segment phrases too (falls back to a
            // single segment whose own t is the whole phrase).
            const target = [...document.querySelectorAll('i[t]')].find(el =>
                el.dataset.stvPhrase === phrase ||
                ((el.getAttribute('t') || '').trim() === phrase &&
                 el.textContent.trim() === phrase)
            );
            if (!target) return;
            target.scrollIntoView({ behavior: 'smooth', block: 'center' });
            target.classList.add('stv-flash');
            setTimeout(() => target.classList.remove('stv-flash'), 2000);
        });

        updatePanelStats();
        updateChapterOverview();
        updateDebugRow();
        return panelEl;
    }

    /**
     * Update the dictionary status line + load button in the panel.
     */
    async function updateDictStatus() {
        if (!panelEl) return;
        const statusEl = panelEl.querySelector('#stv-dict-status');
        const btn = panelEl.querySelector('#stv-dict-btn');
        if (!statusEl || !btn) return;
        const ready = await isDictReady();
        if (ready) {
            const n = await dictCount();
            statusEl.textContent = `Từ điển CC-CEDICT: ${n} mục ✓`;
            btn.style.display = 'none';
        } else {
            statusEl.textContent = 'Từ điển CC-CEDICT: chưa tải';
            btn.style.display = '';
            btn.disabled = false;
            btn.textContent = 'Tải từ điển (~25MB)';
        }
    }

    /**
     * Storage diagnostics readout. Lets the user (who can't open a console
     * on iOS) see whether localStorage writes survive and whether the site
     * clobbers our story-key write.
     */
    function updateDebugRow() {
        if (!panelEl) return;
        const el = panelEl.querySelector('#stv-debug-row');
        if (!el) return;

        // Current $X=X count in story storage right now (post-site-activity).
        let nowCount = '—';
        if (DBG.storyKeyAtStart) {
            nowCount = parseStorageEntries(localStorage.getItem(DBG.storyKeyAtStart))
                .filter(e => e.isSelf).length;
        }

        const fmt = v => (v === null || v === undefined) ? '—' : v;
        const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');

        // Total localStorage usage — quota trouble (iOS ~5MB) shows here.
        let usage = '—';
        try {
            let chars = 0;
            for (let i = 0; i < localStorage.length; i++) {
                const k = localStorage.key(i);
                chars += k.length + (localStorage.getItem(k) || '').length;
            }
            usage = Math.round(chars * 2 / 1024) + ' KB';
        } catch (e) { /* leave dash */ }

        const dbHome = learnIdbBroken
            ? '<b style="color:#C62828">localStorage (fallback!)</b>'
            : 'IndexedDB ✓';

        // Are the site's render functions even visible to us? If excute is
        // missing, every re-render attempt has been a silent no-op.
        let siteFns = '';
        try {
            siteFns = `excute <b>${typeof excute === 'function' ? '✓' : 'KHÔNG CÓ'}</b>` +
                ` · saveNS <b>${typeof saveNS === 'function' ? '✓' : 'KHÔNG CÓ'}</b>`;
        } catch (e) { siteFns = 'site fns: lỗi'; }

        el.innerHTML =
            `<b>Debug</b> · <code>${DBG.storyKeyAtStart || '—'}</code> · DB: ${dbHome}` +
            `<br>${siteFns} · localStorage: <b>${usage}</b>` +
            `<br>$X=X lúc vào: <b>${fmt(DBG.selfCountAtStart)}</b> · sau ghi: <b>${fmt(DBG.selfCountAfterWrite)}</b> · giờ: <b>${nowCount}</b> (đã ghi ${fmt(DBG.lastWriteCount)})` +
            (DBG.syncSkipped ? `<br>Chẩn đoán chương bỏ qua: <b>${esc(DBG.syncSkipped)}</b>` : '') +
            (DBG.errors.length
                ? `<br><span style="color:#C62828">Lỗi gần đây:<br>${DBG.errors.slice(-3).map(esc).join('<br>')}</span>`
                : '');
    }

    /**
     * Render the per-chapter overview: how many phrases the budget applied
     * to this chapter, occurrence totals, and a chip per distinct phrase
     * (purple border = learning, teal = known; tap to jump to it).
     */
    function updateChapterOverview() {
        if (!panelEl) return;
        const container = panelEl.querySelector('#stv-chapter-overview');
        if (!container) return;

        const phrases = Object.keys(lastChapterCounts);
        if (!phrases.length) {
            container.innerHTML = '<div class="stv-overview-title">Chương này: chưa có cụm nào hiển thị</div>';
            return;
        }

        const db = loadDB();
        const totalOccurrences = Object.values(lastChapterCounts).reduce((a, b) => a + b, 0);

        const learningPhrases = phrases.filter(p => {
            const info = db.phrases[p];
            return !info || info.status !== 'known';
        });
        const knownCount = phrases.length - learningPhrases.length;

        // Only learning phrases get chips (known ones need no review action);
        // most frequent first.
        learningPhrases.sort((a, b) => lastChapterCounts[b] - lastChapterCounts[a]);

        const chips = learningPhrases.map(p =>
            `<span class="stv-chip stv-chip-learning" data-phrase="${p}" title="Bấm để nhảy tới">${p} <small>×${lastChapterCounts[p]}</small></span>`
        ).join('');

        container.innerHTML = `
            <div class="stv-overview-title">Chương này: <b>${phrases.length}</b> cụm (${learningPhrases.length} đang học, ${knownCount} đã thuộc) · <b>${totalOccurrences}</b> lần xuất hiện</div>
            ${chips ? `<div class="stv-overview-chips">${chips}</div>` : ''}
        `;
    }

    function updatePanelStats(annotatedCount) {
        if (!panelEl) return;
        updateDebugRow();
        const db = loadDB();
        const { known, learningTotal, singles } = selectActivePhrases(db);

        // Distinct characters across all collected phrases — the real
        // reading-ability unit. Track total vs. those in "known" phrases.
        const allChars = new Set();
        const knownChars = new Set();
        Object.entries(db.phrases).forEach(([phrase, info]) => {
            for (const ch of phrase) {
                if (!/[一-鿿]/.test(ch)) continue;
                allChars.add(ch);
                if (info.status === 'known') knownChars.add(ch);
            }
        });

        const statsEl = panelEl.querySelector('#stv-panel-stats');
        if (statsEl) {
            // "đã lưu X/Y đang học (đang hiện Z)": X are saved in story
            // storage and present here, Y are present in the chapter, Z are
            // rendered as Chinese right now. Z < X → reload to apply the
            // stored set; X = 0 → press Áp dụng to pick a set.
            const chapterInfo = (chapterLearningPresent !== null)
                ? ` · Chương này: đã lưu <b>${chapterLearningActive}</b>/${chapterLearningPresent} đang học` +
                  (chapterRenderedLearning !== null ? ` (đang hiện ${chapterRenderedLearning})` : '')
                : '';
            statsEl.innerHTML =
                `Đang học: <b>${learningTotal}</b>` +
                ` · Đã thuộc: <b>${known.length}</b>` +
                (singles ? ` · 1 ký tự: <b>${singles}</b> (không hiển thị)` : '') +
                `<br>Ký tự khác nhau: <b>${allChars.size}</b> (đã thuộc ${knownChars.size})` +
                chapterInfo;
        }
    }

    function togglePanel() {
        const panel = buildPanel();
        panel.style.display = panel.style.display === 'block' ? 'none' : 'block';
        if (panel.style.display === 'block') {
            updatePanelStats();
            readlogPrefetch().catch(() => { /* the export button retries */ }); // so "Xuất lịch sử đọc" needs no await
        }
    }

    /**
     * Floating "Học" button alongside Chạy/Merge/Scan/Wipe.
     */
    function addLearnButton() {
        const button = document.createElement('button');
        button.textContent = 'Học';
        styleBarButton(button, '#00897B', '#00695C');
        button.addEventListener('click', togglePanel);
        ensureButtonBar().appendChild(button);
    }

    // =====================================================================
    // Debug modal — a read-only diagnostics view. iOS has no console, so
    // this is the only way to see WHY a phrase does or doesn't render.
    //
    // Two parts:
    //  1. Page/story stats: DB home, budget, present-vs-active-vs-rendered
    //     counts, storage $X=X count, name-set size.
    //  2. Phrase inspector: for one phrase (default 你好), every gate it
    //     must clear to render — in DB, ≥2 chars, present in this chapter,
    //     not a name here, status, SRS rank vs budget, in storage, rendered
    //     right now — plus a plain-language verdict. This is what reveals
    //     the common case: a frequently-seen phrase (你好) sinks to the
    //     bottom of the SRS order, so it never wins one of the budget slots
    //     and Áp dụng never re-adds it once it has fallen out of the render.
    // =====================================================================
    const dbgEsc = s => String(s == null ? '' : s)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const dbgYesNo = (ok, yes, no) =>
        `<span class="stv-dbg-badge ${ok ? 'stv-dbg-yes' : 'stv-dbg-no'}">${ok ? '✓' : '✗'} ${dbgEsc(ok ? (yes || 'có') : (no || 'không'))}</span>`;

    /**
     * Everything known about one phrase's render eligibility this chapter.
     * Pure read — mirrors the exact gates applyChapterSet / selectActive-
     * ForChapter use, so a mismatch here is a mismatch in the real path.
     */
    function diagnosePhrase(rawPhrase) {
        const phrase = (rawPhrase || '').trim();
        const db = loadDB();
        const storyKey = getLocalStorageKeyFromURL();
        const text = reconstructChapterText();
        const nameSet = storyNameSet(storyKey);
        const info = db.phrases[phrase] || null;
        const budget = db.settings.budget;

        const inDB = !!info;
        const materializable = phrase && isMaterializable(phrase);
        const inText = !!(phrase && text && text.includes(phrase));
        const isName = nameSet.has(phrase);

        // SRS position among learning phrases present in this chapter — the
        // list Áp dụng slices to `budget`. -1 means not eligible (absent,
        // known, single-char, or a name here).
        const sel = selectActiveForChapter(db, text, nameSet);
        const rank = sel.learningList.indexOf(phrase);
        const withinBudget = rank >= 0 && rank < budget;
        const inActiveWrite = sel.active.includes(phrase);

        const rendered = findRenderedKeptPhrases(db, nameSet).some(r => r.phrase === phrase);
        const storedSelf = new Set(parseStorageEntries(localStorage.getItem(storyKey))
            .filter(e => e.isSelf).map(e => e.left));
        const inStorage = storedSelf.has(phrase);

        // Plain-language verdict, most-blocking gate first.
        let verdict, cls;
        if (!phrase) { verdict = 'Nhập một cụm để kiểm tra.'; cls = 'info'; }
        else if (!inDB) { verdict = 'Chưa có trong kho học — bấm "Thêm" trong bảng Học để thêm.'; cls = 'no'; }
        else if (!materializable) { verdict = 'Chỉ 1 ký tự → không bao giờ hiển thị (chỉ dùng cho nhận diện).'; cls = 'no'; }
        else if (isName) { verdict = 'Đang là name tiếng Việt trong truyện này → luôn hiện nghĩa, không hiện chữ Trung.'; cls = 'no'; }
        else if (info.status === 'known' && !db.settings.showKnown) { verdict = 'Đã thuộc + đang TẮT "Hiện cụm đã thuộc" → bị ẩn. Bật lại trong bảng Học.'; cls = 'no'; }
        else if (!inText) { verdict = 'Không xuất hiện trong chương này → không được chọn (budget chỉ dành cho cụm có mặt).'; cls = 'no'; }
        else if (info.status !== 'known' && rank >= 0 && !withinBudget) {
            verdict = `NGUYÊN NHÂN: là cụm ĐANG HỌC, xếp hạng #${rank + 1}/${sel.learningPresent} (cụm dài xếp trước), vượt budget ${budget} → bị cắt. ` +
                `Nếu đây là cụm bạn đã thuộc (vd 你好), bấm "✓ Thuộc" để nó vào nhóm ĐÃ THUỘC — nhóm này luôn hiện, không tính budget. ` +
                `Hoặc tăng slider budget để hiện nhiều cụm đang học hơn.`;
            cls = 'no';
        }
        else if (rendered) { verdict = 'Đang hiển thị đúng như chữ Trung ✓'; cls = 'yes'; }
        else if (inStorage) { verdict = 'Đã lưu trong kho truyện nhưng chưa render — bấm nút "Chạy" hoặc tải lại trang (F5).'; cls = 'warn'; }
        else if (withinBudget || inActiveWrite) { verdict = 'Đủ điều kiện — bấm "Áp dụng" trong bảng Học để chọn và hiển thị.'; cls = 'yes'; }
        else { verdict = 'Đủ điều kiện hiển thị.'; cls = 'yes'; }

        return { phrase, info, inDB, materializable, inText, isName, budget,
            status: info ? info.status : null, rank, withinBudget, inActiveWrite,
            rendered, inStorage, learningPresent: sel.learningPresent,
            showKnown: db.settings.showKnown, verdict, cls };
    }

    function renderPageStats() {
        const db = loadDB();
        const storyKey = getLocalStorageKeyFromURL();
        const disabled = storyKey && db.settings.disabledStories.includes(storyKey);
        const text = reconstructChapterText();
        const nameSet = storyNameSet(storyKey);
        const { known, learningTotal, singles } = selectActivePhrases(db);
        const sel = selectActiveForChapter(db, text, nameSet);
        const renderedCount = findRenderedKeptPhrases(db, nameSet).length;
        const storedSelf = parseStorageEntries(localStorage.getItem(storyKey))
            .filter(e => e.isSelf).length;
        const dbHome = learnIdbBroken ? 'localStorage (fallback!)' : 'IndexedDB';

        const row = (label, value) =>
            `<div class="stv-dbg-kv"><span>${label}</span><b>${value}</b></div>`;

        return (
            row('Key truyện', `<code>${dbgEsc(storyKey || '—')}</code>`) +
            row('DB', `${dbHome}${dbReady ? ' ✓' : ' (đang tải…)'}`) +
            row('Học cho truyện này', disabled ? 'TẮT' : 'bật') +
            row('Budget / Hiện đã thuộc / Tự động', `${db.settings.budget} · ${db.settings.showKnown ? 'bật' : 'tắt'} · ${db.settings.autoApply ? 'bật' : 'tắt'}`) +
            row('Kho học: đang học / đã thuộc / 1 ký tự', `${learningTotal} · ${known.length} · ${singles}`) +
            row('Độ dài văn bản chương', `${text ? text.length.toLocaleString() : 0} ký tự`) +
            row('Name tiếng Việt trong truyện ($X=Y)', nameSet.size) +
            row('Có mặt trong chương: đang học / đã thuộc', `${sel.learningPresent} · ${sel.knownPresent}`) +
            row('Sẽ chọn khi Áp dụng (active set)', `${sel.active.length} (tối đa ${db.settings.budget} đang học${db.settings.showKnown ? ' + đã thuộc' : ''})`) +
            row('Đã lưu trong kho truyện ($X=X)', storedSelf) +
            row('Đang render như chữ Trung', renderedCount)
        );
    }

    function renderPhraseDiag(phrase) {
        const d = diagnosePhrase(phrase);
        if (!d.phrase) return `<div class="stv-dbg-verdict stv-dbg-v-info">${dbgEsc(d.verdict)}</div>`;

        const meta = d.info
            ? `thêm ${d.info.added || '—'} · ${d.info.exposures} lần xem · lần cuối ${d.info.lastSeen || 'chưa'} · ${d.info.lapses || 0} lần quên${d.info.manual ? ' · thủ công' : ''}${d.info.hv ? ` · HV: ${dbgEsc(d.info.hv)}` : ''}`
            : '—';

        const rankStr = d.rank >= 0
            ? `#${d.rank + 1} / ${d.learningPresent}` + (d.withinBudget ? ` (trong budget ${d.budget})` : ` (ngoài budget ${d.budget})`)
            : '—';

        const checks =
            `<div class="stv-dbg-check">Trong kho học: ${dbgYesNo(d.inDB)}${d.inDB ? ` · trạng thái <b>${dbgEsc(d.status)}</b>` : ''}</div>` +
            (d.inDB ? `<div class="stv-dbg-meta">${meta}</div>` : '') +
            `<div class="stv-dbg-check">≥ 2 ký tự (hiển thị được): ${dbgYesNo(d.materializable)}</div>` +
            `<div class="stv-dbg-check">Có trong chương này: ${dbgYesNo(d.inText)}</div>` +
            `<div class="stv-dbg-check">Là name tiếng Việt ở truyện này: ${dbgYesNo(d.isName, 'có (bị chặn)', 'không')}</div>` +
            `<div class="stv-dbg-check">Hạng chọn (cụm dài trước): <b>${rankStr}</b></div>` +
            `<div class="stv-dbg-check">Trong active set (sẽ ghi): ${dbgYesNo(d.inActiveWrite)}</div>` +
            `<div class="stv-dbg-check">Đã lưu trong kho truyện: ${dbgYesNo(d.inStorage)}</div>` +
            `<div class="stv-dbg-check">Đang render như chữ Trung: ${dbgYesNo(d.rendered)}</div>`;

        return `<div class="stv-dbg-phrase-head">${dbgEsc(d.phrase)}</div>` +
            checks +
            `<div class="stv-dbg-verdict stv-dbg-v-${d.cls}">${dbgEsc(d.verdict)}</div>`;
    }

    let debugModalEl = null;
    function buildDebugModal() {
        if (debugModalEl) return debugModalEl;
        debugModalEl = document.createElement('div');
        debugModalEl.id = 'stv-debug-overlay';
        debugModalEl.innerHTML = `
            <div id="stv-debug-modal" role="dialog" aria-label="Debug">
                <div class="stv-dbg-title">🐞 Debug — thống kê trang
                    <span id="stv-dbg-close" title="Đóng">✕</span>
                </div>
                <div class="stv-dbg-h">Trang / truyện</div>
                <div class="stv-dbg-section" id="stv-dbg-page"></div>
                <div class="stv-dbg-h">Kiểm tra 1 cụm — vì sao hiện / không hiện</div>
                <div class="stv-dbg-inspect">
                    <input type="text" id="stv-dbg-phrase" value="你好" autocomplete="off" placeholder="Nhập cụm Trung…">
                    <button id="stv-dbg-check">Kiểm tra</button>
                </div>
                <div class="stv-dbg-section" id="stv-dbg-result"></div>
            </div>`;
        document.body.appendChild(debugModalEl);

        const close = () => { debugModalEl.style.display = 'none'; };
        debugModalEl.querySelector('#stv-dbg-close').addEventListener('click', close);
        // Tap the dim backdrop (outside the card) to close.
        debugModalEl.addEventListener('click', e => { if (e.target === debugModalEl) close(); });

        const input = debugModalEl.querySelector('#stv-dbg-phrase');
        const runCheck = () => {
            debugModalEl.querySelector('#stv-dbg-result').innerHTML = renderPhraseDiag(input.value);
        };
        debugModalEl.querySelector('#stv-dbg-check').addEventListener('click', runCheck);
        input.addEventListener('keydown', e => {
            if (e.key === 'Enter') { e.preventDefault(); runCheck(); }
        });
        return debugModalEl;
    }

    function refreshDebugModal() {
        if (!debugModalEl) return;
        try {
            debugModalEl.querySelector('#stv-dbg-page').innerHTML = renderPageStats();
            const input = debugModalEl.querySelector('#stv-dbg-phrase');
            debugModalEl.querySelector('#stv-dbg-result').innerHTML = renderPhraseDiag(input.value);
        } catch (e) {
            reportError('Debug modal lỗi', e);
        }
    }

    function toggleDebugModal() {
        const modal = buildDebugModal();
        const show = modal.style.display !== 'flex';
        modal.style.display = show ? 'flex' : 'none';
        if (show) refreshDebugModal();
    }

    /**
     * Floating "Debug" button — opens the read-only diagnostics modal.
     */
    function addDebugButton() {
        const button = document.createElement('button');
        button.textContent = 'Debug';
        styleBarButton(button, '#546E7A', '#455A64');
        button.addEventListener('click', toggleDebugModal);
        ensureButtonBar().appendChild(button);
    }

    function injectStyles() {
        const style = document.createElement('style');
        style.textContent = `
            .stv-learn-phrase { cursor: help; }
            .stv-learn-phrase.stv-learn-learning {
                border-bottom: 2px dotted #9C27B0;
            }
            #stv-learn-tooltip {
                display: none;
                position: absolute;
                z-index: 10002;
                background: #263238;
                color: #fff;
                padding: 10px 12px;
                border-radius: 8px;
                font-family: Arial, sans-serif;
                font-size: 13px;
                max-width: 300px;
                box-shadow: 0 4px 16px rgba(0,0,0,0.35);
                line-height: 1.5;
            }
            #stv-learn-tooltip .stv-tip-close {
                position: absolute; top: 4px; right: 8px;
                color: #B0BEC5; cursor: pointer; padding: 4px;
            }
            #stv-learn-tooltip .stv-tip-phrase { font-size: 20px; }
            #stv-learn-tooltip .stv-tip-pinyin { color: #80CBC4; font-size: 15px; }
            #stv-learn-tooltip .stv-tip-hv { color: #FFCC80; font-size: 13px; }
            #stv-learn-tooltip .stv-tip-meaning { color: #ECEFF1; font-size: 13px; }
            #stv-learn-tooltip .stv-tip-base { color: #80CBC4; font-weight: bold; }
            #stv-learn-tooltip .stv-tip-note { color: #90A4AE; font-size: 11px; font-style: italic; margin-top: 2px; }
            #stv-learn-tooltip .stv-tip-nomatch { color: #90A4AE; font-size: 12px; font-style: italic; }
            #stv-learn-tooltip .stv-tip-nodict { color: #90A4AE; font-size: 12px; }
            #stv-learn-tooltip .stv-tip-meta { color: #B0BEC5; font-size: 12px; }
            #stv-learn-tooltip .stv-tip-suggest { color: #FFD54F; font-size: 12px; margin-top: 2px; }
            #stv-learn-tooltip .stv-tip-actions { margin-top: 6px; display: flex; gap: 6px; }
            #stv-learn-tooltip button {
                background: #37474F; color: #fff; border: none; border-radius: 4px;
                padding: 4px 8px; cursor: pointer; font-size: 12px;
            }
            #stv-learn-tooltip button:hover { background: #455A64; }
            #stv-learn-tooltip button.stv-suggested { background: #F9A825; color: #000; }
            #stv-learn-tooltip.stv-mobile {
                position: fixed;
                left: 8px !important;
                right: 8px;
                top: auto !important;
                bottom: 8px;
                max-width: none;
                font-size: 15px;
                padding: 14px;
                border-radius: 12px;
            }
            #stv-learn-tooltip.stv-mobile .stv-tip-close { font-size: 18px; padding: 8px; }
            #stv-learn-tooltip.stv-mobile .stv-tip-phrase { font-size: 28px; }
            #stv-learn-tooltip.stv-mobile .stv-tip-pinyin { font-size: 19px; }
            #stv-learn-tooltip.stv-mobile .stv-tip-hv,
            #stv-learn-tooltip.stv-mobile .stv-tip-meaning { font-size: 15px; }
            #stv-learn-tooltip.stv-mobile .stv-tip-actions { margin-top: 10px; gap: 10px; }
            #stv-learn-tooltip.stv-mobile button {
                padding: 12px 14px; font-size: 16px; flex: 1;
            }
            #stv-learn-panel {
                display: none;
                position: fixed;
                bottom: 80px;
                right: 28px;
                width: 290px;
                /* Anchored at the bottom and growing upward — cap the
                   height so the title/close never escape past the screen
                   top; the panel scrolls internally instead. */
                max-height: calc(100vh - 110px);
                overflow-y: auto;
                -webkit-overflow-scrolling: touch;
                overscroll-behavior: contain;
                background: #FAFAFA;
                color: #212121;
                border: 1px solid #BDBDBD;
                border-radius: 8px;
                padding: 12px;
                z-index: 10001;
                font-family: Arial, sans-serif;
                font-size: 13px;
                box-shadow: 0 4px 16px rgba(0,0,0,0.25);
            }
            #stv-learn-panel .stv-panel-title {
                font-weight: bold; font-size: 14px;
                display: flex; justify-content: space-between;
                /* Stays pinned while the panel scrolls so ✕ is reachable. */
                position: sticky;
                top: -12px;
                margin: -12px -12px 8px;
                padding: 12px 12px 8px;
                background: #FAFAFA;
                z-index: 1;
            }
            #stv-learn-panel #stv-panel-close { cursor: pointer; color: #757575; }
            #stv-learn-panel .stv-panel-row { display: block; margin-bottom: 8px; }
            #stv-learn-panel input[type=range] { width: 100%; }
            /* The site hides/restyles native checkboxes — force ours back. */
            #stv-learn-panel input[type=checkbox] {
                all: revert;
                appearance: auto;
                -webkit-appearance: checkbox;
                display: inline-block;
                width: 16px;
                height: 16px;
                margin: 0 8px 0 0;
                opacity: 1;
                position: static;
                vertical-align: middle;
                accent-color: #00897B;
                cursor: pointer;
            }
            #stv-learn-panel label.stv-panel-row { cursor: pointer; }
            #stv-learn-panel .stv-manual-row { display: flex; gap: 6px; }
            #stv-learn-panel #stv-manual-input {
                all: revert;
                flex: 1;
                min-width: 0;
                padding: 6px 8px;
                font-size: 14px;
                border: 1px solid #BDBDBD;
                border-radius: 4px;
                background: #fff;
                color: #212121;
            }
            #stv-learn-panel #stv-manual-btn {
                background: #00897B; color: #fff; border: none;
                border-radius: 4px; padding: 6px 12px; cursor: pointer; font-size: 12px;
            }
            #stv-learn-panel #stv-manual-btn:hover { background: #00695C; }
            #stv-learn-panel #stv-dict-row { font-size: 12px; color: #555; }
            #stv-learn-panel #stv-debug-row {
                font-size: 11px; color: #555; background: #F0F0F0;
                border-radius: 4px; padding: 6px; line-height: 1.5;
            }
            #stv-learn-panel #stv-debug-row code { font-size: 11px; word-break: break-all; }
            #stv-learn-panel #stv-dict-btn {
                margin-left: 8px; background: #5C6BC0; color: #fff; border: none;
                border-radius: 4px; padding: 5px 10px; cursor: pointer; font-size: 12px;
            }
            #stv-learn-panel #stv-dict-btn:hover { background: #3F51B5; }
            #stv-learn-panel #stv-dict-btn:disabled { background: #9FA8DA; cursor: default; }
            #stv-learn-panel .stv-panel-buttons { display: flex; gap: 6px; }
            #stv-learn-panel .stv-panel-buttons button {
                flex: 1; background: #00897B; color: #fff; border: none;
                border-radius: 4px; padding: 6px 4px; cursor: pointer; font-size: 12px;
            }
            #stv-learn-panel .stv-panel-buttons button:hover { background: #00695C; }
            #stv-learn-panel .stv-panel-hint { color: #757575; font-size: 11px; }
            #stv-learn-panel .stv-overview-title { font-size: 12px; margin-bottom: 4px; }
            #stv-learn-panel .stv-overview-chips {
                max-height: 140px; overflow-y: auto;
                display: flex; flex-wrap: wrap; gap: 4px;
            }
            #stv-learn-panel .stv-chip {
                display: inline-block; padding: 2px 7px; border-radius: 10px;
                background: #fff; cursor: pointer; font-size: 14px;
                border: 1.5px solid #9C27B0;
            }
            #stv-learn-panel .stv-chip small { color: #757575; font-size: 10px; }
            #stv-learn-panel .stv-chip.stv-chip-known { border-color: #00897B; }
            #stv-learn-panel .stv-chip:hover { background: #F3E5F5; }
            #stv-learn-panel .stv-chip.stv-chip-known:hover { background: #E0F2F1; }
            i.stv-flash {
                outline: 3px solid #FFD54F !important;
                outline-offset: 2px;
                transition: outline-color 0.3s ease;
            }
            i.stv-new-highlight {
                background-color: #FFF59D !important;
                color: #000 !important;
                outline: 1px dashed #F9A825 !important;
                border-radius: 2px;
            }
            /* ===== Debug modal ===== */
            #stv-debug-overlay {
                display: none;
                position: fixed;
                inset: 0;
                background: rgba(0,0,0,0.5);
                z-index: 10003;
                align-items: center;
                justify-content: center;
                padding: 16px;
                font-family: Arial, sans-serif;
            }
            #stv-debug-modal {
                background: #FAFAFA;
                color: #212121;
                width: 100%;
                max-width: 460px;
                max-height: calc(100vh - 32px);
                overflow-y: auto;
                -webkit-overflow-scrolling: touch;
                overscroll-behavior: contain;
                border-radius: 10px;
                padding: 14px;
                box-shadow: 0 8px 32px rgba(0,0,0,0.4);
                font-size: 13px;
            }
            #stv-debug-modal .stv-dbg-title {
                font-weight: bold; font-size: 15px;
                display: flex; justify-content: space-between; align-items: center;
                position: sticky; top: -14px;
                margin: -14px -14px 10px; padding: 14px 14px 10px;
                background: #FAFAFA; z-index: 1;
            }
            #stv-debug-modal #stv-dbg-close { cursor: pointer; color: #757575; padding: 4px 8px; }
            #stv-debug-modal .stv-dbg-h {
                font-weight: bold; font-size: 12px; text-transform: uppercase;
                letter-spacing: 0.04em; color: #546E7A; margin: 12px 0 6px;
            }
            #stv-debug-modal .stv-dbg-section {
                background: #fff; border: 1px solid #E0E0E0; border-radius: 8px;
                padding: 8px 10px;
            }
            #stv-debug-modal .stv-dbg-kv {
                display: flex; justify-content: space-between; gap: 10px;
                padding: 3px 0; border-bottom: 1px solid #F0F0F0;
            }
            #stv-debug-modal .stv-dbg-kv:last-child { border-bottom: none; }
            #stv-debug-modal .stv-dbg-kv span { color: #616161; }
            #stv-debug-modal .stv-dbg-kv b { text-align: right; }
            #stv-debug-modal code { font-size: 11px; word-break: break-all; background: #ECEFF1; padding: 1px 4px; border-radius: 3px; }
            #stv-debug-modal .stv-dbg-inspect { display: flex; gap: 6px; margin-bottom: 8px; }
            #stv-debug-modal #stv-dbg-phrase {
                all: revert; flex: 1; min-width: 0;
                padding: 8px; font-size: 15px;
                border: 1px solid #BDBDBD; border-radius: 5px; box-sizing: border-box;
            }
            #stv-debug-modal #stv-dbg-check {
                all: revert; padding: 8px 14px; background: #546E7A; color: #fff;
                border: none; border-radius: 5px; cursor: pointer; font-size: 14px;
            }
            #stv-debug-modal #stv-dbg-check:hover { background: #455A64; }
            #stv-debug-modal .stv-dbg-phrase-head { font-size: 22px; font-weight: bold; margin-bottom: 6px; }
            #stv-debug-modal .stv-dbg-check { padding: 3px 0; border-bottom: 1px solid #F0F0F0; }
            #stv-debug-modal .stv-dbg-meta { color: #78909C; font-size: 11px; padding: 0 0 3px; }
            #stv-debug-modal .stv-dbg-badge { font-weight: bold; }
            #stv-debug-modal .stv-dbg-yes { color: #2E7D32; }
            #stv-debug-modal .stv-dbg-no { color: #C62828; }
            #stv-debug-modal .stv-dbg-verdict {
                margin-top: 10px; padding: 10px; border-radius: 8px;
                font-size: 13px; line-height: 1.5; border-left: 4px solid #90A4AE;
            }
            #stv-debug-modal .stv-dbg-v-yes { background: #E8F5E9; border-left-color: #2E7D32; }
            #stv-debug-modal .stv-dbg-v-no { background: #FFEBEE; border-left-color: #C62828; }
            #stv-debug-modal .stv-dbg-v-warn { background: #FFF8E1; border-left-color: #F9A825; }
            #stv-debug-modal .stv-dbg-v-info { background: #E3F2FD; border-left-color: #1976D2; }
            @media (max-width: 480px) {
                #stv-learn-panel {
                    left: 8px;
                    right: 8px;
                    width: auto;
                    bottom: 130px;
                    max-height: calc(100vh - 160px);
                }
                #stv-learn-panel .stv-panel-row { margin-bottom: 6px; }
                #stv-learn-panel .stv-overview-chips { max-height: 96px; }
            }
        `;
        document.head.appendChild(style);
    }

    // =====================================================================
    // ===== Original features (extract, merge, scan, wipe, add, pinyin
    // ===== row, speak) — unchanged behavior unless noted.
    // =====================================================================

    /**
     * Load pinyin library dynamically (fallback if @require didn't run)
     */
    function loadPinyinLibrary() {
        return new Promise((resolve, reject) => {
            if (typeof pinyin !== 'undefined') {
                resolve();
                return;
            }
            const script = document.createElement('script');
            script.src = 'https://cdn.jsdelivr.net/npm/pinyin@4.0.0/lib/umd/pinyin.min.js';
            script.crossOrigin = 'anonymous';
            script.onload = () => resolve();
            script.onerror = () => reject(new Error('Failed to load pinyin library'));
            document.head.appendChild(script);
        });
    }

    /**
     * Extract localStorage key pattern from URL
     * For URL: https://sangtacviet.com/truyen/qidian/1/1046597676/864072902/
     * Returns: "qidian1046597676"
     */
    function getLocalStorageKeyFromURL() {
        const url = window.location.pathname;
        const pathParts = url.split('/');
        if (pathParts.length >= 5 && pathParts[1] === 'truyen') {
            const platform = pathParts[2];
            const id = pathParts[4];
            return platform + id;
        }
        return null;
    }

    /**
     * Copy text to clipboard using modern Clipboard API or fallback
     */
    async function copyToClipboard(text) {
        try {
            if (navigator.clipboard && window.isSecureContext) {
                await navigator.clipboard.writeText(text);
                return true;
            } else {
                const textArea = document.createElement('textarea');
                textArea.value = text;
                textArea.style.position = 'fixed';
                textArea.style.left = '-9999px';
                textArea.style.top = '-9999px';
                document.body.appendChild(textArea);
                textArea.focus();
                textArea.select();
                const successful = document.execCommand('copy');
                document.body.removeChild(textArea);
                return successful;
            }
        } catch (err) {
            console.error('Failed to copy to clipboard:', err);
            return false;
        }
    }

    /**
     * Extract localStorage value and copy to clipboard (Ctrl+Shift+E)
     */
    async function extractAndCopyLocalStorage() {
        const storageKey = getLocalStorageKeyFromURL();
        if (!storageKey) {
            showNotification('Could not determine localStorage key from URL', 'error');
            return;
        }
        const storageValue = localStorage.getItem(storageKey);
        if (storageValue === null) {
            showNotification(`localStorage key "${storageKey}" not found`, 'error');
            return;
        }

        const uniqueEntries = [...new Set(
            parseStorageEntries(storageValue).filter(e => e.isSelf).map(e => e.raw)
        )];
        uniqueEntries.sort((a, b) => a.length - b.length);

        const success = await copyToClipboard(uniqueEntries.join('\n'));
        showNotification(
            success ? `Copied "${storageKey}" to clipboard!` : 'Failed to copy to clipboard',
            success ? 'success' : 'error'
        );
    }

    /**
     * Show a temporary notification to the user
     */
    const pendingNotifications = [];
    function flushPendingNotifications() {
        while (pendingNotifications.length && document.body) {
            const [m, t] = pendingNotifications.shift();
            showNotification(m, t);
        }
    }

    function showNotification(message, type = 'info') {
        // document-start: no <body> yet — queue and show after DOM is ready.
        if (!document.body) {
            pendingNotifications.push([message, type]);
            document.addEventListener('DOMContentLoaded', flushPendingNotifications, { once: true });
            return;
        }
        const notification = document.createElement('div');
        notification.textContent = message;
        notification.style.cssText = `
            position: fixed;
            top: 20px;
            right: 20px;
            padding: 10px 15px;
            border-radius: 5px;
            color: white;
            font-family: Arial, sans-serif;
            font-size: 14px;
            z-index: 10000;
            opacity: 0;
            transition: opacity 0.3s ease;
            max-width: 300px;
            word-wrap: break-word;
        `;
        switch (type) {
            case 'success': notification.style.backgroundColor = '#4CAF50'; break;
            case 'error': notification.style.backgroundColor = '#f44336'; break;
            default: notification.style.backgroundColor = '#2196F3';
        }
        document.body.appendChild(notification);
        setTimeout(() => { notification.style.opacity = '1'; }, 10);
        setTimeout(() => {
            notification.style.opacity = '0';
            setTimeout(() => {
                if (notification.parentNode) notification.parentNode.removeChild(notification);
            }, 300);
        }, 3000);
    }

    /**
     * Shared container for the floating buttons. A wrapping flex row
     * anchored bottom-right: on narrow (mobile) screens buttons wrap into
     * extra rows above instead of running off the left edge.
     * First-added button renders rightmost (row-reverse).
     */
    let buttonBarEl = null;
    function ensureButtonBar() {
        if (buttonBarEl) return buttonBarEl;
        buttonBarEl = document.createElement('div');
        buttonBarEl.id = 'stv-button-bar';
        buttonBarEl.style.cssText = `
            position: fixed;
            bottom: 28px;
            right: 80px;
            display: flex;
            flex-direction: row-reverse;
            flex-wrap: wrap;
            gap: 6px;
            justify-content: flex-start;
            max-width: calc(100vw - 96px);
            z-index: 10000;
        `;
        document.body.appendChild(buttonBarEl);
        return buttonBarEl;
    }

    /**
     * The bar paints above everything (z-index 10000) — including the
     * SITE's own dialogs. The reader settings sheet opens right under our
     * buttons and its bottom row becomes untappable. So: hide the bar while
     * a site overlay covers it, bring it back when that overlay closes.
     *
     * "Overlay" = an element painted at the bar's own coordinates that is
     * positioned, reasonably large, not part of our UI, and either stacked
     * (z-index >= 1) or a fixed panel with a solid background — a dialog
     * that stacks purely by DOM order still counts. The size floor is what
     * keeps the site's small fixed bits (the gear FAB, the domain watermark
     * pill) from hiding the bar for good.
     */
    const OVERLAY_MIN_W_RATIO = 0.35; // of viewport width
    const OVERLAY_MIN_H_RATIO = 0.20; // of viewport height
    const OUR_UI_SELECTOR = '[id^="stv-"], [class^="stv-"], [class*=" stv-"]';

    function hasSolidBackground(cs) {
        if (cs.backgroundImage && cs.backgroundImage !== 'none') return true;
        const m = /^rgba?\(([^)]+)\)$/.exec(cs.backgroundColor || '');
        if (!m) return false;
        const parts = m[1].split(',');
        return parts.length < 4 || parseFloat(parts[3]) > 0.1;
    }

    function isSiteOverlay(el) {
        if (!el || el === document.body || el === document.documentElement) return false;
        if (el.closest && el.closest(OUR_UI_SELECTOR)) return false;
        const cs = getComputedStyle(el);
        if (cs.position !== 'fixed' && cs.position !== 'absolute' && cs.position !== 'sticky') return false;
        if (cs.visibility === 'hidden' || cs.display === 'none' || parseFloat(cs.opacity) === 0) return false;
        const stacked = parseInt(cs.zIndex, 10) >= 1;
        if (!stacked && !(cs.position === 'fixed' && hasSolidBackground(cs))) return false;
        const r = el.getBoundingClientRect();
        return r.width >= window.innerWidth * OVERLAY_MIN_W_RATIO &&
               r.height >= window.innerHeight * OVERLAY_MIN_H_RATIO;
    }

    function overlayCoversBar() {
        if (!buttonBarEl || !document.elementsFromPoint) return false;
        // Hidden with visibility (not display) precisely so the rect stays
        // measurable while hidden — that is how we notice the modal closing.
        const r = buttonBarEl.getBoundingClientRect();
        if (!r.width || !r.height) return false;
        const xs = [r.left + 2, (r.left + r.right) / 2, r.right - 2];
        const ys = [r.top + 2, (r.top + r.bottom) / 2, r.bottom - 2];
        for (const x of xs) {
            for (const y of ys) {
                // elementsFromPoint returns the whole stack at the point,
                // not just the topmost, so the covering dialog shows up
                // whether or not our bar is currently painted over it.
                for (const el of document.elementsFromPoint(x, y)) {
                    if (isSiteOverlay(el)) return true;
                }
            }
        }
        return false;
    }

    let barHiddenByOverlay = false;
    function updateButtonBarVisibility() {
        if (!buttonBarEl) return;
        let covered = false;
        try { covered = overlayCoversBar(); } catch (e) { covered = false; }
        if (covered === barHiddenByOverlay) return;
        barHiddenByOverlay = covered;
        buttonBarEl.style.visibility = covered ? 'hidden' : 'visible';
        buttonBarEl.style.pointerEvents = covered ? 'none' : 'auto';
    }

    let barVisibilityTimer = null;
    function scheduleButtonBarVisibility() {
        clearTimeout(barVisibilityTimer);
        barVisibilityTimer = setTimeout(updateButtonBarVisibility, 120);
    }

    /**
     * Re-check on anything that can open or close a site dialog. The poll
     * only runs while the bar is hidden — a cheap guarantee that it comes
     * back even if a close path fires no observable event.
     */
    function watchForSiteOverlays() {
        if (!buttonBarEl) return;
        new MutationObserver(scheduleButtonBarVisibility).observe(document.body, {
            childList: true, subtree: true,
            attributes: true, attributeFilter: ['style', 'class', 'hidden']
        });
        ['click', 'touchend', 'transitionend', 'animationend'].forEach(evt =>
            document.addEventListener(evt, scheduleButtonBarVisibility, true));
        window.addEventListener('resize', scheduleButtonBarVisibility);
        window.addEventListener('scroll', scheduleButtonBarVisibility, { passive: true });
        setInterval(() => { if (barHiddenByOverlay) updateButtonBarVisibility(); }, 1000);
        scheduleButtonBarVisibility();
    }

    function styleBarButton(button, color, hoverColor) {
        button.style.cssText = `
            padding: 10px 15px;
            background-color: ${color};
            color: white;
            border: none;
            border-radius: 5px;
            cursor: pointer;
            font-family: Arial, sans-serif;
            font-size: 14px;
            transition: background-color 0.3s ease;
        `;
        button.addEventListener('mouseover', () => { button.style.backgroundColor = hoverColor; });
        button.addEventListener('mouseout', () => { button.style.backgroundColor = color; });
    }

    /**
     * Create and add run button to the page
     */
    function addRunButton() {
        const button = document.createElement('button');
        button.textContent = 'Chạy';
        styleBarButton(button, '#2196F3', '#1976D2');
        button.addEventListener('click', () => {
            try {
                if (typeof saveNS === 'function') saveNS();
                if (typeof excute === 'function') excute();
                setTimeout(annotateRenderedPhrases, 1500);
            } catch (error) {
                console.error('Error executing run functions:', error);
                showNotification('Error executing run functions', 'error');
            }
        });
        ensureButtonBar().appendChild(button);
    }

    /**
     * Create and add the scan button. Scans the rendered chapter and
     * auto-collects candidate phrases into the learning DB (see
     * scanAndCollect).
     */
    function addScanButton() {
        const button = document.createElement('button');
        button.textContent = 'Scan';
        styleBarButton(button, '#9C27B0', '#7B1FA2');
        button.addEventListener('click', scanAndCollect);
        ensureButtonBar().appendChild(button);
    }

    /**
     * Add a phrase/character to the learning DB. Returns true if newly
     * added. Harvests the Hán-Việt reading from a matching rendered segment
     * if present (meanings come from CC-CEDICT, not the page).
     */
    function learnAddPhrase(phrase) {
        phrase = (phrase || '').trim();
        if (!phrase) return 'empty';
        const db = loadDB();
        const added = dbAddPhrase(db, phrase, true);
        const seg = [...document.querySelectorAll('i[t]')].find(el =>
            (el.getAttribute('t') || '').trim() === phrase
        );
        if (seg) {
            const info = db.phrases[phrase];
            const h = (seg.getAttribute('h') || '').trim();
            if (h && !info.hv) info.hv = h;
        }
        if (!saveDB(db)) return 'error';
        return added ? 'added' : 'exists';
    }

    /**
     * "Mới" toggle: highlight every <i t> segment whose phrase is NOT yet
     * in the learning DB (or stored as $X=X) — i.e. material you haven't
     * collected. While active, clicking a highlighted segment adds it.
     * The complement of Scan: Scan grabs all-known phrases automatically;
     * this surfaces phrases containing new characters to add by hand.
     */
    let newHighlightActive = false;

    function collectedSet() {
        const db = loadDB();
        const collected = new Set(Object.keys(db.phrases));
        const storyKey = getLocalStorageKeyFromURL();
        if (storyKey) {
            parseStorageEntries(localStorage.getItem(storyKey)).forEach(entry => {
                if (entry.isSelf && entry.left) collected.add(entry.left);
            });
        }
        return collected;
    }

    function applyNewHighlight() {
        const collected = collectedSet();
        // Characters you already have, from every collected phrase.
        const knownChars = new Set();
        collected.forEach(p => {
            for (const ch of p) knownChars.add(ch);
        });

        let count = 0;
        document.querySelectorAll('i[t]').forEach(el => {
            const t = (el.getAttribute('t') || '').trim();
            // Only Chinese segments, not already collected.
            if (!t || collected.has(t)) return;
            if (!/[一-鿿]/.test(t)) return;
            // Highlight ONLY phrases with a character you don't have yet.
            // All-known-character phrases are Scan's job, not yours.
            if ([...t].every(ch => knownChars.has(ch))) return;
            el.classList.add('stv-new-highlight');
            count++;
        });
        return count;
    }

    function clearNewHighlight() {
        document.querySelectorAll('i.stv-new-highlight').forEach(el =>
            el.classList.remove('stv-new-highlight')
        );
    }

    function refreshNewHighlight() {
        if (!newHighlightActive) return;
        clearNewHighlight();
        applyNewHighlight();
    }

    function addNewHighlightButton() {
        const button = document.createElement('button');
        button.textContent = 'Mới';
        styleBarButton(button, '#5C6BC0', '#3F51B5');
        button.addEventListener('click', () => {
            newHighlightActive = !newHighlightActive;
            if (newHighlightActive) {
                const n = applyNewHighlight();
                button.textContent = 'Mới ✓';
                button.style.backgroundColor = '#3949AB';
                showNotification(`${n} cụm có chữ mới (chưa có trong kho)`, 'info');
            } else {
                clearNewHighlight();
                button.textContent = 'Mới';
                button.style.backgroundColor = '#5C6BC0';
            }
        });
        ensureButtonBar().appendChild(button);
    }

    /**
     * Find the next <i t> segment that is adjacent in the original Chinese:
     * only whitespace-only text nodes may sit between the two elements.
     * Punctuation, <br>, or any other element breaks adjacency (those exist
     * in the source text too).
     */
    function nextAdjacentSegment(el) {
        let n = el.nextSibling;
        while (n) {
            if (n.nodeType === Node.TEXT_NODE && !n.textContent.trim()) {
                n = n.nextSibling;
                continue;
            }
            if (n.nodeType === Node.ELEMENT_NODE && n.matches('i[t]')) return n;
            return null;
        }
        return null;
    }

    /**
     * Scan the rendered chapter for candidate phrases and auto-collect
     * them into the learning DB. A candidate is a segment whose phrase:
     *  - is at least 2 characters (single chars break the MT),
     *  - is NOT already collected (learn DB / story / global $X=X),
     *  - is made entirely of characters you already know (every char
     *    appears in some collected phrase).
     * Single-character segments get a rescue pass: a known single char is
     * merged with its adjacent all-known segments to form candidates —
     * BOTH directions are tried (prev+char AND char+next), so 你 between
     * 看到 and 了 yields both 看到你 and 你了 if each is all-known.
     * New phrases enter the learning queue; the budget decides when they
     * actually render as Chinese (from the next chapter load).
     */
    function scanAndCollect() {
        // The button must ALWAYS answer — an uncaught error here used to
        // look like "Scan does nothing".
        try {
            doScanAndCollect();
        } catch (e) {
            reportError('Scan thất bại', e);
        }
    }

    function doScanAndCollect() {
        if (!dbReady) {
            showNotification('DB học đang tải — đợi 1–2 giây rồi bấm lại', 'error');
            return;
        }
        const storageKey = getLocalStorageKeyFromURL();
        if (!storageKey) {
            showNotification('Could not determine localStorage key from URL', 'error');
            return;
        }

        const db = loadDB();
        const collected = new Set(Object.keys(db.phrases));
        parseStorageEntries(localStorage.getItem(storageKey)).forEach(entry => {
            if (entry.isSelf && entry.left) collected.add(entry.left);
        });

        const knownChars = new Set();
        collected.forEach(p => {
            for (const ch of p) knownChars.add(ch);
        });

        if (knownChars.size === 0) {
            showNotification('No known characters yet — add some phrases first', 'info');
            return;
        }

        const segText = el => (el.getAttribute('t') || '').trim();
        const allKnown = t => t && [...t].every(ch => knownChars.has(ch));
        // Merged phrases longer than this are clauses, not vocabulary.
        const MAX_MERGED_CHARS = 6;

        const candidates = new Set();
        const segments = [...document.querySelectorAll('i[t]')];

        // Pass 1: whole segments that qualify on their own.
        segments.forEach(el => {
            const t = segText(el);
            if (!t || collected.has(t) || !isMaterializable(t)) return;
            if (allKnown(t)) candidates.add(t);
        });

        // Pass 2: rescue known single-char segments by merging with their
        // adjacent known segments — BOTH the preceding and following one.
        const prevOf = new Map();
        segments.forEach(el => {
            const next = nextAdjacentSegment(el);
            if (next) prevOf.set(next, el);
        });

        const tryMerge = merged => {
            if (!merged || collected.has(merged) || candidates.has(merged)) return;
            if ([...merged].length > MAX_MERGED_CHARS || !allKnown(merged)) return;
            candidates.add(merged);
        };

        segments.forEach(el => {
            const t = segText(el);
            if ([...t].length !== 1 || !knownChars.has(t)) return;

            // Try both neighbours independently (not next-or-prev).
            const prev = prevOf.get(el);
            if (prev) tryMerge(segText(prev) + t);
            const next = nextAdjacentSegment(el);
            if (next) tryMerge(t + segText(next));
        });

        if (candidates.size === 0) {
            showNotification('Không tìm thấy cụm mới nào (biết hết chữ) trong chương này', 'info');
            return;
        }

        let added = 0;
        candidates.forEach(p => {
            if (dbAddPhrase(db, p)) added++;
        });
        const saved = saveDB(db);
        updatePanelStats();

        console.log('STV-Learn: scan collected', [...candidates].join(', '));
        if (!saved) {
            showNotification(`Tìm thấy ${added} cụm mới nhưng LƯU THẤT BẠI — xem Debug trong bảng Học`, 'error');
            return;
        }
        showNotification(`Đã thêm ${added} cụm mới vào DB học — sẽ hiển thị dần theo budget`, 'success');

        // Harvest hv/meaning for the new phrases from this chapter's
        // <i h= v=> attributes right away.
        annotateRenderedPhrases();
    }

    /**
     * Add keyboard shortcut (Ctrl+Shift+E) to extract localStorage
     */
    function addKeyboardShortcut() {
        document.addEventListener('keydown', (event) => {
            if (event.ctrlKey && event.shiftKey && event.key === 'E') {
                event.preventDefault();
                extractAndCopyLocalStorage();
            }
        });
    }

    /**
     * Add Chinese word to localStorage + learning DB
     */
    function addChineseToLocalStorage() {
        const storageKey = getLocalStorageKeyFromURL();
        if (!storageKey) {
            showNotification('Could not determine localStorage key from URL', 'error');
            return;
        }
        const zwInput = document.getElementById('zw');
        if (!zwInput) {
            showNotification('Could not find Chinese input field', 'error');
            return;
        }
        const chineseText = zwInput.value.trim();
        if (!chineseText) {
            showNotification('Please enter Chinese text first', 'error');
            return;
        }

        // Record in the learning DB (master store).
        const db = loadDB();
        const isNew = dbAddPhrase(db, chineseText, true);
        saveDB(db);
        updatePanelStats();

        let currentValue = localStorage.getItem(storageKey) || '';
        const newEntry = `$${chineseText}=${chineseText}`;

        if (currentValue.includes(newEntry)) {
            showNotification(
                isNew ? `"${chineseText}" added to learn DB (already in story)` : `"${chineseText}" already exists in this story!`,
                isNew ? 'success' : 'error'
            );
            return;
        }

        if (currentValue) {
            currentValue = currentValue.replace(/~\/\/~$/, '');
            currentValue += `~//~${newEntry}~//~`;
        } else {
            currentValue = `${newEntry}~//~`;
        }

        const allEntries = currentValue.split('~//~').filter(entry => entry.trim());
        allEntries.sort((a, b) => {
            const aMatch = a.match(/^\$(.+)=(.+)$/);
            const bMatch = b.match(/^\$(.+)=(.+)$/);
            if (aMatch && bMatch) return aMatch[1].length - bMatch[1].length;
            return a.length - b.length;
        });
        try {
            localStorage.setItem(storageKey, allEntries.join('~//~') + '~//~');
        } catch (e) {
            reportError('Ghi tên vào kho truyện thất bại (bộ nhớ trình duyệt đầy)', e);
            showNotification(`Không lưu được "${chineseText}" vào truyện — bộ nhớ đầy`, 'error');
            return;
        }

        const shownNow = siteReRender();
        const singleNote = !isMaterializable(chineseText)
            ? ' (1 ký tự: chỉ truyện này, không tự lan)'
            : '';
        showNotification(`Added "${chineseText}"${isNew ? ' (+learn DB)' : ''}${singleNote}${shownNow ? ' — nếu chưa hiện, tải lại trang (F5)!' : ' — tải lại trang để hiển thị!'}`, 'success');
    }

    /**
     * Get pinyin for Chinese text using pinyin.js library
     */
    function getPinyin(chineseText) {
        try {
            if (typeof pinyin === 'undefined' || typeof pinyin.pinyin === 'undefined') {
                return '';
            }
            const result = pinyin.pinyin(chineseText, {
                toneType: 'symbol', // tone marks (mā)
                type: 'array',
                heteronym: true,
                segment: true,
                group: true
            });
            if (Array.isArray(result)) return result.join(' ');
            return result || '';
        } catch (error) {
            console.error('Error converting to pinyin:', error);
            return '';
        }
    }

    /**
     * Update pinyin when Chinese input changes
     */
    function updatePinyin() {
        const zwInput = document.getElementById('zw');
        const pinyinInput = document.getElementById('pinyin');
        if (!zwInput || !pinyinInput) return;
        const chineseText = zwInput.value.trim();
        pinyinInput.value = chineseText ? getPinyin(chineseText) : '';
    }

    /**
     * Pronounce the Chinese text in the #zw input
     */
    function speakChinese() {
        const zwInput = document.getElementById('zw');
        const text = zwInput ? zwInput.value.trim() : '';
        if (!text) {
            showNotification('Please enter Chinese text first', 'error');
            return;
        }
        speakText(text);
    }

    /**
     * Add pinyin row to nsbox
     */
    function addPinyinRow() {
        const nsbox = document.getElementById('nsbox');
        if (!nsbox) return;
        if (document.getElementById('pinyin')) return;

        const zwRow = Array.from(nsbox.querySelectorAll('.row')).find(row =>
            row.querySelector('#zw')
        );
        if (!zwRow) return;

        const pinyinRow = document.createElement('div');
        pinyinRow.className = 'row';
        pinyinRow.innerHTML = `
            <span style="display:inline-block;width:30px;color:white;font-size:12px;padding:6px;background:green;">py</span>
            <input class="col" style="padding:0;font-size: 12px;" id="pinyin" placeholder="Pinyin" readonly>
            <button class="btn btn-info" type="button" id="getPinyinBtn" style="font-size: 12px;"><i class="fas fa-language"></i></button>
            <button class="btn btn-warning" type="button" id="speakChineseBtn" style="font-size: 12px;" title="Pronounce Chinese word"><i class="fas fa-volume-up"></i></button>
        `;
        zwRow.parentNode.insertBefore(pinyinRow, zwRow.nextSibling);

        const getPinyinBtn = document.getElementById('getPinyinBtn');
        if (getPinyinBtn) getPinyinBtn.addEventListener('click', updatePinyin);

        const speakBtn = document.getElementById('speakChineseBtn');
        if (speakBtn) speakBtn.addEventListener('click', speakChinese);

        const zwInput = document.getElementById('zw');
        if (zwInput) {
            zwInput.addEventListener('input', updatePinyin);
            if (zwInput.value.trim()) updatePinyin();
        }
    }

    /**
     * Add button to the nsbox element
     */
    function addButtonToNsbox() {
        const nsbox = document.getElementById('nsbox');
        if (!nsbox) return;
        if (document.getElementById('addChineseBtn')) return;

        const zwRow = Array.from(nsbox.querySelectorAll('.row')).find(row =>
            row.querySelector('#zw')
        );

        if (zwRow) {
            const addButton = document.createElement('button');
            addButton.id = 'addChineseBtn';
            addButton.className = 'btn btn-success';
            addButton.type = 'button';
            addButton.style.fontSize = '12px';
            addButton.innerHTML = '<i class="fas fa-plus"></i> Add';
            addButton.title = 'Add Chinese word to localStorage';
            addButton.addEventListener('click', () => {
                try { addChineseToLocalStorage(); } catch (e) { reportError('Thêm từ thất bại', e); }
            });

            const searchButton = zwRow.querySelector('button[onclick*="googlesearch"]');
            if (searchButton) {
                searchButton.parentNode.insertBefore(addButton, searchButton.nextSibling);
            } else {
                zwRow.appendChild(addButton);
            }
        }

        addPinyinRow();
        addCapitalizeAllButton();
    }

    /**
     * Add a "Hoa Toàn Bộ" button next to the English "Dùng" button
     * (the one that calls addSuperName('el')).
     */
    function addCapitalizeAllButton() {
        if (document.getElementById('capitalizeEnglishBtn')) return;

        const dungBtn = document.querySelector('button[onclick="addSuperName(\'el\')"]');
        if (!dungBtn) return;

        const newBtn = document.createElement('button');
        newBtn.id = 'capitalizeEnglishBtn';
        newBtn.type = 'button';
        newBtn.textContent = 'Hoa Toàn Bộ';
        newBtn.style.float = 'right';
        newBtn.style.marginRight = '4px';

        // addSuperName('el','a') doesn't work, so title-case the input value
        // ourselves and then call the regular addSuperName('el').
        newBtn.addEventListener('click', () => {
            const englishInput = document.getElementById('addnameboxip4');
            if (!englishInput) {
                showNotification('Could not find English input field', 'error');
                return;
            }
            const value = englishInput.value.trim();
            if (!value) {
                showNotification('Please enter English text first', 'error');
                return;
            }
            englishInput.value = value
                .toLowerCase()
                .replace(/\b\p{L}/gu, ch => ch.toUpperCase());

            if (typeof addSuperName === 'function') {
                addSuperName('el');
            } else {
                showNotification('addSuperName function not available', 'error');
            }
        });

        // Insert before the Dùng button so they sit side-by-side
        dungBtn.parentNode.insertBefore(newBtn, dungBtn);
    }

    /**
     * Monitor for nsbox element and add button when it appears
     */
    function monitorForNsbox() {
        addButtonToNsbox();
        const observer = new MutationObserver((mutations) => {
            mutations.forEach((mutation) => {
                mutation.addedNodes.forEach((node) => {
                    if (node.nodeType === Node.ELEMENT_NODE) {
                        if (node.id === 'nsbox' || node.querySelector('#nsbox')) {
                            addButtonToNsbox();
                        }
                    }
                });
            });
        });
        observer.observe(document.body, { childList: true, subtree: true });
        setInterval(addButtonToNsbox, 1000);
    }

    /**
     * Initialize the script
     */
    function init() {
        // document-start: record storage state for the debug row. Story
        // storage is only ever written on user command (Áp dụng / add
        // buttons) — automatic writes raced the site's late content load
        // on mobile and clobbered manual additions.
        try {
            recordStorageProbe();
            localStorage.removeItem('STV_ACTIVE_CACHE');  // legacy auto-apply cache
            localStorage.removeItem('STV_PERSIST_PROBE'); // legacy reload-survival probe
        } catch (e) {
            reportError('Khởi tạo thất bại', e);
        }
        // Async: load the authoritative DB from IndexedDB (and migrate the
        // old localStorage copy out of the quota-starved localStorage).
        initLearnDB();

        const start = () => {
            injectStyles();
            addRunButton();
            addScanButton();
            addNewHighlightButton();
            addLearnButton();
            addNoteButton();
            addDebugButton();
            watchForSiteOverlays(); // step aside when the site opens a dialog
            addKeyboardShortcut();
            try { startReadingLog(); } catch (e) { reportError('Nhật ký đọc không khởi động được', e); }
            setupTooltipDelegation();
            monitorForNsbox();
            watchForChapterContent(); // renders keeps directly into the DOM

            loadPinyinLibrary().catch(err => console.error('Could not load pinyin library:', err));
        };

        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', start);
        } else {
            start();
        }

        console.log('STV Chinese Learning Companion v2 loaded.');
    }

    init();

})();
