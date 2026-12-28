'use strict';

const { symbolRoot, uniqueSymbolRoots } = require('./explore-resolve');

// A resolved entry without a SymbolCRC is not verified by the PLC, so it is
// re-resolved after this time to pick up a changed PLC program.
const UNSECURED_TTL_MS = 5 * 60 * 1000;
// A symbol the PLC did not export is re-probed at most this often. Bounds the
// cost of reading a symbol that does not exist (one scoped explore per DB and
// interval instead of one per read) and the delay until a symbol that was
// downloaded later is picked up.
const MISSING_TTL_MS = 60 * 1000;
// Right after a detected PLC program change (clear / forgetRoot) a missing
// symbol is re-probed this often, for one MISSING_TTL_MS. An explore that
// runs while the PLC is still being loaded can come back without the symbols
// of a DB; they must not stay "missing" for a full minute then.
const SETTLE_MISSING_TTL_MS = 10 * 1000;
// An explore of a DB / memory area is taken as current for this long: a
// symbol of the same root that misses the cache within this time was not
// exported by that explore and is missing, without exploring again. Keeps
// several askers of different symbols (a subscription, a read, a write)
// from each exploring the same DB in a row at start-up, after a reconnect
// and after a PLC program change.
const ROOT_FRESH_MS = 2 * 1000;
// A PLC error on a resolved symbol is verified by resolving its DB again
// (see SymbolResolveCache.markVerifyUnchanged). A verification that found
// nothing new is repeated for the same DB and error after this time,
// doubling up to VERIFY_RETRY_MAX_MS.
const VERIFY_RETRY_BASE_MS = 10 * 1000;
const VERIFY_RETRY_MAX_MS = UNSECURED_TTL_MS;

// How a PLC answers an access with a stale address (the symbol was deleted,
// moved or changed by a download). For reference only: the endpoint does
// not interpret these codes, it resolves the DB again after any PLC error
// and compares, so a firmware with other codes is handled the same way.
// Observed with test/scripts/live-program-change.js:
//   wrong SymbolCRC / address no longer valid (error number -17)
//     0x8009890012cbffef  S7-1500 FW V4.1
//     0x8009890012c9ffef  S7-1200 FW V4.7 (also: variable retyped or renamed)
//     0x800989000ebeffef  S7-1500 FW V2.9
//   variable deleted from its DB, S7-1500: also retyped (error number -255)
//     0x814e88000962ff01  S7-1200 FW V4.7
//     0x814e8800099cff01  S7-1500 FW V4.1
//     0x814e880007fdff01  S7-1500 FW V2.9
//   whole DB deleted (error number -12)
//     0x8020ab0019a2fff4  S7-1200 FW V4.7
//     0x8020ab00199afff4  S7-1500 FW V4.1
//     0x8020ab001992fff4  S7-1500 FW V2.9
// Bits 16..31 of a code differ from firmware to firmware; the low 16 bits
// are the signed error number.
//
// The one code the endpoint does know: PLC is busy (answer to reads and
// writes while a download is applied). It says nothing about the address,
// and an explore at that moment would see a half-loaded program, so it is
// not verified. Matched with bits 16..31 masked out.
//     0xaff4830002ecff9c  S7-1200 FW V4.7, S7-1500 FW V2.9 / V4.1
const PLC_BUSY_HEX = Object.freeze([
    'aff4830002ecff9c'
]);
const CODE_MASK = 0xFFFFFFFF0000FFFFn;
const PLC_BUSY_MASKED = new Set(PLC_BUSY_HEX.map((hex) => BigInt(`0x${hex}`) & CODE_MASK));
const HEX64_RE = /[0-9a-f]{16}/g;

function hexCodesOf(message) {
    return ((message || '').toLowerCase().match(HEX64_RE) || []).map((hex) => BigInt(`0x${hex}`));
}

/**
 * True when a PLC error message carries a code that is known not to be
 * about the address (PLC busy during a download).
 * @param {string} message
 * @returns {boolean}
 */
function isPlcBusyError(message) {
    return hexCodesOf(message).some((code) => PLC_BUSY_MASKED.has(code & CODE_MASK));
}

/**
 * Signed error number (low 16 bits) of the first 64-bit PLC code in an
 * error message, for diagnostics: it is the part of a code that does not
 * change from firmware to firmware (e.g. -17, -255, -12).
 * @param {string} message
 * @returns {number|null}
 */
function plcErrorNumber(message) {
    const codes = hexCodesOf(message);
    return codes.length ? Number(BigInt.asIntN(16, codes[0])) : null;
}

/**
 * Symbol resolution cache of an endpoint: symbolic path -> access address,
 * SymbolCRC and datatype, plus the paths the PLC is known not to export.
 *
 * Expiry policy:
 *   - Entries with a SymbolCRC do not expire by time. The PLC checks the
 *     CRC on every read/write and answers a stale entry with an error.
 *   - Entries without a SymbolCRC expire after unsecuredTtlMs.
 *   - Missing entries expire after missingTtlMs; entries recorded within
 *     missingTtlMs after a detected PLC program change (forgetRoot) expire
 *     after settleMissingTtlMs.
 *
 * PLC program change: when the PLC answers a resolved symbol with an error,
 * the endpoint forgets the DB of the symbol (forgetRoot), resolves it again
 * and compares. A symbol that resolves differently was stale and the access
 * is repeated. When nothing changed, the error has another cause;
 * markVerifyUnchanged then starts a backoff for this DB and error
 * (verifyRetryBaseMs doubling up to verifyRetryMaxMs), so such an error
 * costs one explore per backoff step instead of one per access.
 */
class SymbolResolveCache {
    /**
     * @param {object} [options]
     * @param {number} [options.unsecuredTtlMs]
     * @param {number} [options.missingTtlMs]
     * @param {number} [options.settleMissingTtlMs]
     * @param {number} [options.rootFreshMs]
     * @param {number} [options.verifyRetryBaseMs]
     * @param {number} [options.verifyRetryMaxMs]
     * @param {() => number} [options.now] - clock, injectable for tests
     */
    constructor(options = {}) {
        this._unsecuredTtlMs = options.unsecuredTtlMs ?? UNSECURED_TTL_MS;
        this._missingTtlMs = options.missingTtlMs ?? MISSING_TTL_MS;
        this._settleMissingTtlMs = options.settleMissingTtlMs ?? SETTLE_MISSING_TTL_MS;
        this._rootFreshMs = options.rootFreshMs ?? ROOT_FRESH_MS;
        this._verifyRetryBaseMs = options.verifyRetryBaseMs ?? VERIFY_RETRY_BASE_MS;
        this._verifyRetryMaxMs = options.verifyRetryMaxMs ?? VERIFY_RETRY_MAX_MS;
        // Missing entries recorded before this time use the settle TTL.
        this._settleUntil = 0;
        this._now = options.now || (() => Date.now());
        /** @type {Map<string, {address: string, symbolCrc: number, datatype: string, resolvedAt: number}>} */
        this._resolved = new Map();
        /** @type {Map<string, {error: string, checkedAt: number, askedAt: number}>} */
        this._missing = new Map();
        /** @type {Map<string, {count: number, at: number}>} root + error -> verifications without a change */
        this._verifyUnchanged = new Map();
        /** @type {Map<string, number>} root -> time its last explore finished */
        this._rootExploredAt = new Map();
    }

    /**
     * An explore of this root just finished and seeded the cache.
     * @param {string} root - DB name or memory area
     */
    noteRootExplored(root) {
        this._rootExploredAt.set(root, this._now());
    }

    /**
     * @param {string} root
     * @returns {boolean} true while the last explore of this root is recent
     *   enough to stand for the current PLC program (rootFreshMs) and
     *   nothing asked for a new one since (forgetRoot, clear, clearMissing)
     */
    isRootFresh(root) {
        const at = this._rootExploredAt.get(root);
        if (at === undefined) return false;
        if (this._now() - at > this._rootFreshMs) {
            this._rootExploredAt.delete(root);
            return false;
        }
        return true;
    }

    /**
     * @param {string} symbolPath
     * @returns {{address: string, symbolCrc: number, datatype: string, resolvedAt: number}|null}
     */
    get(symbolPath) {
        const entry = this._resolved.get(symbolPath);
        if (!entry) return null;
        if (!entry.symbolCrc && this._now() - entry.resolvedAt > this._unsecuredTtlMs) {
            this._resolved.delete(symbolPath);
            return null;
        }
        return entry;
    }

    /** Store a resolved symbol. A symbol that resolves is no longer missing. */
    set(symbolPath, address, symbolCrc, datatype) {
        this._resolved.set(symbolPath, { address, symbolCrc, datatype, resolvedAt: this._now() });
        this._missing.delete(symbolPath);
    }

    /**
     * @param {string} symbolPath
     * @returns {{error: string, checkedAt: number}|null}
     */
    getMissing(symbolPath) {
        const entry = this._missing.get(symbolPath);
        if (!entry) return null;
        const now = this._now();
        if (this._missingExpired(entry, now)) {
            this._missing.delete(symbolPath);
            return null;
        }
        entry.askedAt = now;
        return entry;
    }

    _missingExpired(entry, now) {
        const ttl = entry.checkedAt < this._settleUntil ? this._settleMissingTtlMs : this._missingTtlMs;
        return now - entry.checkedAt > ttl;
    }

    /** Remember that an explore did not export this symbol. */
    markMissing(symbolPath, error) {
        // Drop expired entries on the way so paths that are never asked for
        // again (e.g. changing typos in msg-driven reads) cannot pile up.
        const now = this._now();
        for (const [path, entry] of this._missing) {
            if (this._missingExpired(entry, now)) this._missing.delete(path);
        }
        this._missing.set(symbolPath, { error, checkedAt: now, askedAt: now });
    }

    /**
     * An explore of this root just ran: every symbol of the root that is
     * still known as missing was checked by it as well, so its entry counts
     * from now. Keeps the re-probes of one root in step (one explore per
     * interval instead of one per group of symbols that went missing at
     * different times, e.g. a read and a write). Only entries that are
     * still asked for are kept alive this way; one that nobody looked up
     * for a whole interval expires as usual.
     * @param {string} root - DB name or memory area
     */
    refreshMissingOfRoot(root) {
        const now = this._now();
        for (const [path, entry] of this._missing) {
            if (now - entry.askedAt > this._missingTtlMs) continue;
            if (!this._resolved.has(path) && symbolRoot(path) === root) entry.checkedAt = now;
        }
    }

    /**
     * Forget what is known about one DB / memory area, resolved and missing
     * (the PLC answered one of its symbols with an error, or a subscription
     * reported a stale item of it): the next resolve of one of its symbols
     * explores it again.
     * @param {string} root
     */
    forgetRoot(root) {
        for (const path of this._resolved.keys()) {
            if (symbolRoot(path) === root) this._resolved.delete(path);
        }
        for (const path of this._missing.keys()) {
            if (symbolRoot(path) === root) this._missing.delete(path);
        }
        this._rootExploredAt.delete(root);
        this._settleUntil = this._now() + this._missingTtlMs;
    }

    /**
     * Forget all missing symbols and verification backoffs, keep resolved
     * ones (e.g. after a reconnect).
     */
    clearMissing() {
        this._missing.clear();
        this._verifyUnchanged.clear();
        this._rootExploredAt.clear();
    }

    /**
     * Resolving this root again after the given PLC error changed nothing
     * for the symbols that failed (or was not possible): the error is not
     * explained by a stale address. Starts or extends the backoff that
     * isVerifySuppressed reports.
     * @param {string} root - DB name or memory area
     * @param {string} error - PLC error text
     */
    markVerifyUnchanged(root, error) {
        const now = this._now();
        for (const [key, entry] of this._verifyUnchanged) {
            if (now - entry.at > 2 * this._verifyRetryMaxMs) this._verifyUnchanged.delete(key);
        }
        const key = `${root}\n${error}`;
        const prev = this._verifyUnchanged.get(key);
        this._verifyUnchanged.set(key, { count: prev ? prev.count + 1 : 1, at: now });
    }

    /**
     * @param {string} root
     * @param {string} error
     * @returns {boolean} true while the last verification of this root for
     *   this error found nothing new and its backoff has not passed
     */
    isVerifySuppressed(root, error) {
        const entry = this._verifyUnchanged.get(`${root}\n${error}`);
        if (!entry) return false;
        const wait = Math.min(this._verifyRetryBaseMs * 2 ** (entry.count - 1), this._verifyRetryMaxMs);
        return this._now() - entry.at <= wait;
    }

    /**
     * A verification found a changed symbol in this root: its errors are
     * judged afresh from now on.
     * @param {string} root
     */
    clearVerifyOfRoot(root) {
        const prefix = `${root}\n`;
        for (const key of this._verifyUnchanged.keys()) {
            if (key.startsWith(prefix)) this._verifyUnchanged.delete(key);
        }
    }

    get resolvedCount() {
        return this._resolved.size;
    }

    get missingCount() {
        return this._missing.size;
    }
}

/**
 * Resolver on top of a SymbolResolveCache. Cache misses trigger one scoped
 * explore per affected DB / memory area, unless that root was explored a
 * moment ago (SymbolResolveCache.isRootFresh); exploreRoot must seed the
 * cache with everything the explore exported.
 *
 * @param {object} deps
 * @param {SymbolResolveCache} deps.cache
 * @param {(root: string) => Promise<any>} deps.exploreRoot
 */
function createSymbolResolver({ cache, exploreRoot }) {
    /** @type {Map<string, Promise<any>>} root -> explore in flight */
    const inflight = new Map();

    // Concurrent resolves that miss on the same root share one explore
    // instead of queueing one explore each behind the client lock.
    function exploreRootShared(root) {
        let pending = inflight.get(root);
        if (!pending) {
            pending = (async () => exploreRoot(root))();
            inflight.set(root, pending);
            const release = () => {
                if (inflight.get(root) === pending) inflight.delete(root);
            };
            pending.then(release, release);
        }
        return pending;
    }

    /**
     * Resolve a batch of symbols. Returns one entry per symbol (same order as
     * input): the cache entry, or `{ address: null, symbolCrc: 0, error }`.
     * Rejects when an explore fails (e.g. connection lost); nothing is marked
     * missing in that case.
     * @param {string[]} symbols
     */
    async function resolveBatch(symbols) {
        const entries = new Array(symbols.length);
        const unresolvedIndices = [];

        for (let i = 0; i < symbols.length; i++) {
            const cached = cache.get(symbols[i]);
            if (cached) {
                entries[i] = cached;
                continue;
            }
            const missing = cache.getMissing(symbols[i]);
            if (missing) {
                entries[i] = { address: null, symbolCrc: 0, error: missing.error };
                continue;
            }
            unresolvedIndices.push(i);
        }

        if (unresolvedIndices.length === 0) return entries;

        const unresolvedPaths = unresolvedIndices.map(i => symbols[i]);
        for (const root of uniqueSymbolRoots(unresolvedPaths)) {
            if (!cache.isRootFresh(root)) {
                await exploreRootShared(root);
                cache.noteRootExplored(root);
            }
            cache.refreshMissingOfRoot(root);
        }

        for (const idx of unresolvedIndices) {
            const symbol = symbols[idx];
            const cached = cache.get(symbol);
            if (cached) {
                entries[idx] = cached;
                continue;
            }
            const error = `Symbol '${symbol}' was not exported by explore of ${symbolRoot(symbol)}`;
            cache.markMissing(symbol, error);
            entries[idx] = { address: null, symbolCrc: 0, error };
        }

        return entries;
    }

    /**
     * Stop sharing explores that are already running: the next miss starts a
     * fresh one. Call together with cache.forgetRoot() when the PLC program
     * changed, so a resolve never joins an explore from before the change.
     */
    function reset() {
        inflight.clear();
    }

    return { resolveBatch, reset };
}

module.exports = {
    PLC_BUSY_HEX,
    isPlcBusyError,
    plcErrorNumber,
    UNSECURED_TTL_MS,
    VERIFY_RETRY_BASE_MS,
    VERIFY_RETRY_MAX_MS,
    MISSING_TTL_MS,
    SETTLE_MISSING_TTL_MS,
    ROOT_FRESH_MS,
    SymbolResolveCache,
    createSymbolResolver
};
