'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
    UNSECURED_TTL_MS,
    MISSING_TTL_MS,
    SETTLE_MISSING_TTL_MS,
    ROOT_FRESH_MS,
    VERIFY_RETRY_BASE_MS,
    VERIFY_RETRY_MAX_MS,
    isPlcBusyError,
    plcErrorNumber,
    SymbolResolveCache,
    createSymbolResolver
} = require('../lib/s7plus/symbol-resolve-cache');

function fakeClock(start = 1_000_000) {
    let t = start;
    const now = () => t;
    now.advance = (ms) => { t += ms; };
    return now;
}

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
}

describe('PLC error code helpers', () => {
    it('isPlcBusyError recognizes the answer during a download, whatever bits 16..31 are', () => {
        assert.equal(isPlcBusyError('PLC: Read error (0xaff4830002ecff9c)'), true);
        assert.equal(isPlcBusyError('PLC: Write error (0xaff483001234ff9c)'), true);
        assert.equal(isPlcBusyError('PLC: Read error (0x8009890012cbffef)'), false);
        assert.equal(isPlcBusyError('PLC: Read error (0x123)'), false);
        assert.equal(isPlcBusyError(''), false);
        assert.equal(isPlcBusyError(undefined), false);
    });

    it('plcErrorNumber returns the signed low 16 bits of a 64-bit code', () => {
        assert.equal(plcErrorNumber('PLC: Read error (0x8009890012cbffef)'), -17);
        assert.equal(plcErrorNumber('PLC: Read error (0x814e88000962ff01)'), -255);
        assert.equal(plcErrorNumber('PLC: Write error (0x8020ab0019a2fff4)'), -12);
        assert.equal(plcErrorNumber('PLC: Read error (0xaff4830002ecff9c)'), -100);
        assert.equal(plcErrorNumber('PLC: Read error (0x123)'), null);
        assert.equal(plcErrorNumber(undefined), null);
    });
});

describe('SymbolResolveCache', () => {
    it('keeps a CRC-secured entry without time limit', () => {
        const now = fakeClock();
        const cache = new SymbolResolveCache({ now });
        cache.set('DB1.a', '8A0E0001.A', 0xABCD, 'Int');

        now.advance(24 * 60 * 60 * 1000);

        const entry = cache.get('DB1.a');
        assert.equal(entry.address, '8A0E0001.A');
        assert.equal(entry.symbolCrc, 0xABCD);
        assert.equal(entry.datatype, 'Int');
    });

    it('expires an entry without SymbolCRC after the unsecured TTL', () => {
        const now = fakeClock();
        const cache = new SymbolResolveCache({ now });
        cache.set('DB1.a', '8A0E0001.A', 0, 'Int');

        now.advance(UNSECURED_TTL_MS);
        assert.ok(cache.get('DB1.a'), 'still valid at the TTL');

        now.advance(1);
        assert.equal(cache.get('DB1.a'), null);
        assert.equal(cache.resolvedCount, 0);
    });

    it('expires a missing entry after the missing TTL', () => {
        const now = fakeClock();
        const cache = new SymbolResolveCache({ now });
        cache.markMissing('DB1.nope', 'not exported');

        now.advance(MISSING_TTL_MS);
        assert.equal(cache.getMissing('DB1.nope').error, 'not exported');

        now.advance(1);
        assert.equal(cache.getMissing('DB1.nope'), null);
        assert.equal(cache.missingCount, 0);
    });

    it('a resolved symbol is no longer missing', () => {
        const cache = new SymbolResolveCache({ now: fakeClock() });
        cache.markMissing('DB1.late', 'not exported');
        cache.set('DB1.late', '8A0E0001.B', 0x1, 'Int');

        assert.equal(cache.getMissing('DB1.late'), null);
        assert.ok(cache.get('DB1.late'));
    });

    it('clearMissing keeps resolved entries', () => {
        const cache = new SymbolResolveCache({ now: fakeClock() });
        cache.set('DB1.a', '8A0E0001.A', 0x1, 'Int');
        cache.markMissing('DB1.nope', 'not exported');

        cache.clearMissing();
        assert.ok(cache.get('DB1.a'));
        assert.equal(cache.getMissing('DB1.nope'), null);
    });

    it('backs off the verification of a root and error that found nothing new', () => {
        const now = fakeClock();
        const cache = new SymbolResolveCache({ now });
        assert.equal(cache.isVerifySuppressed('DB1', 'PLC: Read error (0x1)'), false);

        cache.markVerifyUnchanged('DB1', 'PLC: Read error (0x1)');
        assert.equal(cache.isVerifySuppressed('DB1', 'PLC: Read error (0x1)'), true);
        assert.equal(cache.isVerifySuppressed('DB1', 'PLC: Read error (0x2)'), false, 'another error is judged on its own');
        assert.equal(cache.isVerifySuppressed('DB2', 'PLC: Read error (0x1)'), false, 'another root is judged on its own');

        now.advance(VERIFY_RETRY_BASE_MS + 1);
        assert.equal(cache.isVerifySuppressed('DB1', 'PLC: Read error (0x1)'), false);

        // Second verification without a change: the wait doubles.
        cache.markVerifyUnchanged('DB1', 'PLC: Read error (0x1)');
        now.advance(VERIFY_RETRY_BASE_MS + 1);
        assert.equal(cache.isVerifySuppressed('DB1', 'PLC: Read error (0x1)'), true);
        now.advance(VERIFY_RETRY_BASE_MS);
        assert.equal(cache.isVerifySuppressed('DB1', 'PLC: Read error (0x1)'), false);
    });

    it('caps the verification backoff at the maximum', () => {
        const now = fakeClock();
        const cache = new SymbolResolveCache({ now });
        for (let i = 0; i < 20; i++) cache.markVerifyUnchanged('DB1', 'e');
        now.advance(VERIFY_RETRY_MAX_MS);
        assert.equal(cache.isVerifySuppressed('DB1', 'e'), true);
        now.advance(1);
        assert.equal(cache.isVerifySuppressed('DB1', 'e'), false);
    });

    it('clearVerifyOfRoot and clearMissing end the verification backoff', () => {
        const cache = new SymbolResolveCache({ now: fakeClock() });
        cache.markVerifyUnchanged('DB1', 'e');
        cache.markVerifyUnchanged('DB10', 'e');
        cache.clearVerifyOfRoot('DB1');
        assert.equal(cache.isVerifySuppressed('DB1', 'e'), false);
        assert.equal(cache.isVerifySuppressed('DB10', 'e'), true, 'only the named root');
        cache.clearMissing();
        assert.equal(cache.isVerifySuppressed('DB10', 'e'), false);
    });

    it('a verification backoff that was not touched for a long time starts over', () => {
        const now = fakeClock();
        const cache = new SymbolResolveCache({ now });
        for (let i = 0; i < 6; i++) cache.markVerifyUnchanged('DB1', 'e');
        now.advance(2 * VERIFY_RETRY_MAX_MS + 1);
        cache.markVerifyUnchanged('DB2', 'other');
        cache.markVerifyUnchanged('DB1', 'e');
        now.advance(VERIFY_RETRY_BASE_MS + 1);
        assert.equal(cache.isVerifySuppressed('DB1', 'e'), false);
    });

    it('re-probes missing symbols sooner for a while after a detected PLC program change', () => {
        const now = fakeClock();
        const cache = new SymbolResolveCache({ now });
        cache.forgetRoot('DB1'); // PLC program change detected
        cache.markMissing('DB1.x', 'not exported');

        now.advance(SETTLE_MISSING_TTL_MS - 1);
        assert.ok(cache.getMissing('DB1.x'));
        now.advance(2);
        assert.equal(cache.getMissing('DB1.x'), null, 'expired after the settle TTL');

        // Recorded after the settle window: the normal TTL applies again.
        now.advance(MISSING_TTL_MS);
        cache.markMissing('DB1.x', 'not exported');
        now.advance(SETTLE_MISSING_TTL_MS + 1);
        assert.ok(cache.getMissing('DB1.x'));
        now.advance(MISSING_TTL_MS);
        assert.equal(cache.getMissing('DB1.x'), null);
    });

    it('refreshMissingOfRoot restarts the TTL of the missing entries of that root that are still asked for', () => {
        const now = fakeClock();
        const cache = new SymbolResolveCache({ now });
        cache.markMissing('DB1.asked', 'not exported');
        cache.markMissing('DB1.forgotten', 'not exported');
        cache.markMissing('DB2.other', 'not exported');
        now.advance(MISSING_TTL_MS - 10);
        assert.ok(cache.getMissing('DB1.asked'));
        assert.ok(cache.getMissing('DB2.other'));
        now.advance(20); // all three are past their TTL now

        cache.refreshMissingOfRoot('DB1'); // an explore of DB1 just ran

        assert.ok(cache.getMissing('DB1.asked'), 'checked by that explore as well');
        assert.equal(cache.getMissing('DB1.forgotten'), null, 'nobody asked for it: expires as usual');
        assert.equal(cache.getMissing('DB2.other'), null, 'other root untouched');

        now.advance(MISSING_TTL_MS - 5);
        assert.ok(cache.getMissing('DB1.asked'), 'counts from the refresh');
    });

    it('forgetRoot drops resolved and missing entries of one root', () => {
        const now = fakeClock();
        const cache = new SymbolResolveCache({ now });
        cache.set('DB1.a', '8A0E0001.A', 0x1, 'Int');
        cache.set('DB10.a', '8A0E000A.A', 0x2, 'Int');
        cache.markMissing('DB1.nope', 'not exported');
        cache.markMissing('DB10.nope', 'not exported');

        cache.forgetRoot('DB1');

        assert.equal(cache.get('DB1.a'), null);
        assert.equal(cache.getMissing('DB1.nope'), null);
        assert.ok(cache.get('DB10.a'));
        assert.ok(cache.getMissing('DB10.nope'));

        // A detected change: missing symbols are re-probed sooner for a while.
        cache.markMissing('DB1.nope', 'not exported');
        now.advance(SETTLE_MISSING_TTL_MS + 1);
        assert.equal(cache.getMissing('DB1.nope'), null);
    });

    it('drops expired missing entries when a new one is recorded', () => {
        const now = fakeClock();
        const cache = new SymbolResolveCache({ now });
        for (let i = 0; i < 100; i++) cache.markMissing(`DB1.typo${i}`, 'not exported');
        assert.equal(cache.missingCount, 100);

        now.advance(MISSING_TTL_MS + 1);
        cache.markMissing('DB1.other', 'not exported');
        assert.equal(cache.missingCount, 1);
    });
});

describe('createSymbolResolver', () => {
    // PLC stand-in: catalog maps root -> exported symbol names.
    function setup(catalog, options = {}) {
        const now = fakeClock();
        const cache = new SymbolResolveCache({ now });
        const explored = [];
        const resolver = createSymbolResolver({
            cache,
            exploreRoot: async (root) => {
                explored.push(root);
                if (options.beforeSeed) await options.beforeSeed(root);
                for (const name of catalog[root] || []) {
                    cache.set(name, '8A0E0001.A', 0xABCD, 'Int');
                }
            }
        });
        return { now, cache, explored, resolver };
    }

    it('explores a DB once for a symbol that does not exist', async () => {
        const { explored, resolver } = setup({ DB1: ['DB1.a'] });

        const first = await resolver.resolveBatch(['DB1.a', 'DB1.nope']);
        const second = await resolver.resolveBatch(['DB1.a', 'DB1.nope']);
        const third = await resolver.resolveBatch(['DB1.nope']);

        assert.deepEqual(explored, ['DB1']);
        assert.equal(first[0].address, '8A0E0001.A');
        for (const entries of [first, second]) {
            assert.equal(entries[1].address, null);
            assert.equal(entries[1].symbolCrc, 0);
            assert.equal(entries[1].error, "Symbol 'DB1.nope' was not exported by explore of DB1");
        }
        assert.equal(second[0].address, '8A0E0001.A');
        assert.equal(third[0].error, first[1].error);
    });

    it('still explores for a symbol that was never asked for before, once the last explore is not fresh any more', async () => {
        const { now, explored, resolver } = setup({ DB1: ['DB1.a'] });

        await resolver.resolveBatch(['DB1.nope']);
        now.advance(ROOT_FRESH_MS + 1);
        await resolver.resolveBatch(['DB1.other']);

        assert.deepEqual(explored, ['DB1', 'DB1']);
    });

    it('a symbol that misses the cache right after an explore of its DB is missing without another explore', async () => {
        const { now, cache, explored, resolver } = setup({ DB1: ['DB1.a'] });

        await resolver.resolveBatch(['DB1.nope']); // e.g. a subscription
        now.advance(20);
        const read = await resolver.resolveBatch(['DB1.a', 'DB1.other']); // a read
        now.advance(400);
        const write = await resolver.resolveBatch(['DB1.third']); // a write

        assert.deepEqual(explored, ['DB1']);
        assert.equal(read[0].address, '8A0E0001.A');
        assert.match(read[1].error, /'DB1\.other' was not exported by explore of DB1/);
        assert.match(write[0].error, /'DB1\.third' was not exported/);
        assert.equal(cache.missingCount, 3);
    });

    it('forgetRoot and clearMissing ask for a new explore at once', async () => {
        const { cache, explored, resolver } = setup({ DB1: ['DB1.a'] });

        await resolver.resolveBatch(['DB1.a']);
        cache.forgetRoot('DB1');
        await resolver.resolveBatch(['DB1.a']);
        cache.clearMissing();
        await resolver.resolveBatch(['DB1.nope']);

        assert.deepEqual(explored, ['DB1', 'DB1', 'DB1']);
    });

    it('probes a missing symbol again after the missing TTL and picks it up', async () => {
        const catalog = { DB1: ['DB1.a'] };
        const { now, explored, resolver } = setup(catalog);

        await resolver.resolveBatch(['DB1.late']);
        catalog.DB1.push('DB1.late'); // downloaded to the PLC afterwards

        now.advance(MISSING_TTL_MS);
        const cachedMiss = await resolver.resolveBatch(['DB1.late']);
        assert.ok(cachedMiss[0].error);
        assert.equal(explored.length, 1);

        now.advance(1);
        const found = await resolver.resolveBatch(['DB1.late']);
        assert.equal(found[0].address, '8A0E0001.A');
        assert.equal(explored.length, 2);

        await resolver.resolveBatch(['DB1.late']);
        assert.equal(explored.length, 2);
    });

    it('missing symbols of one DB that were recorded at different times are re-probed together', async () => {
        const { cache, now, explored, resolver } = setup({ DB1: ['DB1.a'] });
        const cycle = async () => {
            await resolver.resolveBatch(['DB1.a', 'DB1.nope1']); // read
            now.advance(30);
            await resolver.resolveBatch(['DB1.nope2']); // write
            now.advance(470);
        };
        await resolver.resolveBatch(['DB1.a', 'DB1.nope1']);
        now.advance(ROOT_FRESH_MS + 400);
        await resolver.resolveBatch(['DB1.nope2']); // first asked for a little later
        assert.equal(explored.length, 2);

        // Cyclic reads and writes for a good three minutes (the entries
        // expire every 60.5 s at this cycle time): one explore per interval
        // serves both symbols.
        for (let i = 0; i < 370; i++) await cycle();
        assert.equal(explored.length, 2 + 3);
        assert.equal(cache.missingCount, 2);
    });

    it('explores each root of a batch once', async () => {
        const { explored, resolver } = setup({ DB1: ['DB1.a', 'DB1.b'], DB2: ['DB2.x'] });

        const entries = await resolver.resolveBatch(['DB1.a', 'DB2.x', 'DB1.b', 'DB2.nope']);

        assert.deepEqual(explored, ['DB1', 'DB2']);
        assert.deepEqual(entries.map((e) => !!e.error), [false, false, false, true]);
    });

    it('concurrent resolves on the same DB share one explore', async () => {
        const gate = deferred();
        const { now, explored, resolver } = setup(
            { DB1: ['DB1.a', 'DB1.b'] },
            { beforeSeed: () => gate.promise }
        );

        const p1 = resolver.resolveBatch(['DB1.a']);
        const p2 = resolver.resolveBatch(['DB1.b']);
        const p3 = resolver.resolveBatch(['DB1.nope']);
        gate.resolve();
        const [r1, r2, r3] = await Promise.all([p1, p2, p3]);

        assert.deepEqual(explored, ['DB1']);
        assert.equal(r1[0].address, '8A0E0001.A');
        assert.equal(r2[0].address, '8A0E0001.A');
        assert.ok(r3[0].error);

        // The shared explore is released once it settled.
        now.advance(ROOT_FRESH_MS + 1);
        await resolver.resolveBatch(['DB1.other']);
        assert.deepEqual(explored, ['DB1', 'DB1']);
    });

    it('a failed explore rejects and does not mark the symbols missing', async () => {
        const cache = new SymbolResolveCache({ now: fakeClock() });
        let calls = 0;
        const resolver = createSymbolResolver({
            cache,
            exploreRoot: async () => {
                calls++;
                if (calls === 1) throw new Error('connection lost');
                cache.set('DB1.a', '8A0E0001.A', 0xABCD, 'Int');
            }
        });

        await assert.rejects(resolver.resolveBatch(['DB1.a']), /connection lost/);
        assert.equal(cache.missingCount, 0);

        const entries = await resolver.resolveBatch(['DB1.a']);
        assert.equal(entries[0].address, '8A0E0001.A');
        assert.equal(calls, 2);
    });

    it('a synchronously throwing explore rejects the resolve', async () => {
        const cache = new SymbolResolveCache({ now: fakeClock() });
        const resolver = createSymbolResolver({
            cache,
            exploreRoot: () => { throw new Error('not connected'); }
        });

        await assert.rejects(resolver.resolveBatch(['DB1.a']), /not connected/);
        await assert.rejects(resolver.resolveBatch(['DB1.a']), /not connected/);
    });

    it('reset starts a fresh explore instead of joining a running one', async () => {
        const gates = [deferred(), deferred()];
        let started = 0;
        const { cache, explored, resolver } = setup(
            { DB1: ['DB1.a'] },
            { beforeSeed: () => gates[started++].promise }
        );

        const before = resolver.resolveBatch(['DB1.a']);
        // PLC program changed while the first explore is still running.
        cache.forgetRoot('DB1');
        resolver.reset();
        const after = resolver.resolveBatch(['DB1.a']);

        gates[0].resolve();
        gates[1].resolve();
        await Promise.all([before, after]);

        assert.deepEqual(explored, ['DB1', 'DB1']);
    });
});

describe('endpoint symbol resolution cache', () => {
    function buildEndpoint() {
        let Ctor;
        const RED = {
            settings: {},
            nodes: {
                createNode(node) {
                    node._warnings = [];
                    node.status = () => {};
                    node.warn = (m) => { node._warnings.push(m); };
                    node.log = () => {};
                    node.error = () => {};
                    node.on = () => {};
                },
                registerType(_name, ctor) { Ctor = ctor; }
            },
            auth: { needsPermission: () => (_req, _res, next) => next && next() },
            httpAdmin: { post: () => {} }
        };
        require('../nodes/s7complus-endpoint')(RED);
        return new Ctor({ id: 'ep', address: '', timeout: 5000 });
    }

    function flatSymbol(name, computedCrc = 0xABCD, accessSequence = '8A0E0001.A') {
        return { name, accessSequence, computedCrc, softdatatypeName: 'Int' };
    }

    // catalog: root -> flat symbols; mutable so a test can "download" to the PLC.
    function makeClient(catalog, extras = {}) {
        const state = { explores: [], reads: 0, clearBrowseStateCalls: 0 };
        const client = {
            connected: true,
            socketAlive: true,
            clearBrowseState() { state.clearBrowseStateCalls++; },
            async browseFull(options) {
                const root = options.scope.dbs[0] || options.scope.areas[0];
                state.explores.push(root);
                return { symbols: catalog[root] || [], meta: {} };
            },
            async readValues(addresses) {
                state.reads++;
                return {
                    values: addresses.map(() => 42),
                    errors: addresses.map(() => 0n)
                };
            },
            ...extras
        };
        return { client, state };
    }

    async function withClockOffset(offsetMs, fn) {
        const realNow = Date.now;
        Date.now = () => realNow() + offsetMs;
        try {
            return await fn();
        } finally {
            Date.now = realNow;
        }
    }

    it('reads with a missing symbol explore the DB only once', async () => {
        const node = buildEndpoint();
        const { client, state } = makeClient({ DB1: [flatSymbol('DB1.a'), flatSymbol('DB1.b')] });
        node.client = client;

        for (let i = 0; i < 5; i++) {
            const result = await node.resolveAndRead(['DB1.a', 'DB1.nope', 'DB1.b']);
            assert.equal(result['DB1.a'].status, 'ok');
            assert.equal(result['DB1.b'].status, 'ok');
            assert.equal(result['DB1.nope'].status, 'error');
            assert.match(result['DB1.nope'].error, /was not exported by explore of DB1/);
        }

        assert.deepEqual(state.explores, ['DB1']);
        assert.equal(state.reads, 5);
    });

    it('writes to a missing symbol explore the DB only once', async () => {
        const node = buildEndpoint();
        const { client, state } = makeClient({ DB1: [flatSymbol('DB1.a')] });
        node.client = client;

        for (let i = 0; i < 3; i++) {
            const result = await node.resolveAndWrite([
                { name: 'DB1.nope', address: 'DB1.nope', datatype: 'Int', value: 1 }
            ]);
            assert.equal(result['DB1.nope'].status, 'error');
        }

        assert.deepEqual(state.explores, ['DB1']);
    });

    it('a read and a write that ask for different missing symbols one after the other share one explore', async () => {
        const node = buildEndpoint();
        const { client, state } = makeClient({ DB1: [flatSymbol('DB1.a')] }, {
            async writeValues(addresses) { return { errors: addresses.map(() => 0n) }; }
        });
        node.client = client;

        const read = await node.resolveAndRead(['DB1.a', 'DB1.nopeRead']);
        const write = await node.resolveAndWrite([{ name: 'DB1.nopeWrite', address: 'DB1.nopeWrite', datatype: 'Int', value: 1 }]);

        assert.equal(read['DB1.a'].status, 'ok');
        assert.match(read['DB1.nopeRead'].error, /was not exported/);
        assert.match(write['DB1.nopeWrite'].error, /was not exported/);
        assert.deepEqual(state.explores, ['DB1']);
    });

    it('picks up a symbol downloaded later once the missing entry expired', async () => {
        const node = buildEndpoint();
        const catalog = { DB1: [flatSymbol('DB1.a')] };
        const { client, state } = makeClient(catalog);
        node.client = client;

        await node.resolveAndRead(['DB1.late']);
        catalog.DB1.push(flatSymbol('DB1.late'));

        const early = await node.resolveAndRead(['DB1.late']);
        assert.equal(early['DB1.late'].status, 'error');
        assert.equal(state.explores.length, 1);

        await withClockOffset(MISSING_TTL_MS + 1000, async () => {
            const late = await node.resolveAndRead(['DB1.late']);
            assert.equal(late['DB1.late'].status, 'ok');
        });
        assert.equal(state.explores.length, 2);
    });

    it('does not re-explore CRC-secured symbols after 5 minutes', async () => {
        const node = buildEndpoint();
        const { client, state } = makeClient({ DB1: [flatSymbol('DB1.a'), flatSymbol('DB1.b')] });
        node.client = client;

        await node.resolveAndRead(['DB1.a', 'DB1.b']);
        await withClockOffset(60 * 60 * 1000, async () => {
            const result = await node.resolveAndRead(['DB1.a', 'DB1.b']);
            assert.equal(result['DB1.a'].status, 'ok');
        });

        assert.deepEqual(state.explores, ['DB1']);
    });

    it('re-explores a symbol without SymbolCRC after 5 minutes', async () => {
        const node = buildEndpoint();
        const { client, state } = makeClient({ DB1: [flatSymbol('DB1.a'), flatSymbol('DB1.plain', 0)] });
        node.client = client;

        await node.resolveAndRead(['DB1.a', 'DB1.plain']);
        await withClockOffset(UNSECURED_TTL_MS + 1000, async () => {
            await node.resolveAndRead(['DB1.a']);
            assert.equal(state.explores.length, 1, 'CRC-secured symbol alone needs no explore');
            await node.resolveAndRead(['DB1.a', 'DB1.plain']);
        });

        assert.deepEqual(state.explores, ['DB1', 'DB1']);
    });

    // The PLC answers a stale address with a family/firmware specific code.
    // The endpoint does not interpret it; these are the answers that were
    // observed, plus one that never was.
    const STALE_CODES = {
        'S7-1500 FW V4.1 (0x...12cbffef)': 0x8009890012cbffefn,
        'S7-1200 FW V4.7 (0x...12c9ffef)': 0x8009890012c9ffefn,
        'S7-1500 FW V2.9 (0x...0ebeffef)': 0x800989000ebeffefn,
        'S7-1200 FW V4.7, deleted variable (0x814e...ff01)': 0x814e88000962ff01n,
        'S7-1500 FW V4.1, deleted variable (0x814e...ff01)': 0x814e8800099cff01n,
        'S7-1200 FW V4.7, deleted DB (0x8020...fff4)': 0x8020ab0019a2fff4n,
        'S7-1500 FW V4.1, deleted DB (0x8020...fff4)': 0x8020ab00199afff4n,
        'a firmware not measured yet (other bits 16..31)': 0x800989007777ffefn,
        'a firmware with entirely different codes': 0x8123456700000001n
    };

    for (const [plc, staleCode] of Object.entries(STALE_CODES)) {
        it(`a read follows a PLC program change on the stale-address answer of ${plc} and picks up missing symbols`, async () => {
            const node = buildEndpoint();
            const catalog = { DB1: [flatSymbol('DB1.a', 0x1)] };
            let failNextRead = false;
            const { client, state } = makeClient(catalog, {
                async readValues(addresses) {
                    const stale = failNextRead;
                    failNextRead = false;
                    return {
                        values: addresses.map(() => 42),
                        errors: addresses.map(() => (stale ? staleCode : 0n))
                    };
                }
            });
            node.client = client;

            const before = await node.resolveAndRead(['DB1.a', 'DB1.late']);
            assert.equal(before['DB1.late'].status, 'error');

            // TIA download: DB1.late exists now and DB1.a got a new SymbolCRC.
            catalog.DB1 = [flatSymbol('DB1.a', 0x2), flatSymbol('DB1.late', 0x3)];
            failNextRead = true;

            const after = await node.resolveAndRead(['DB1.a', 'DB1.late']);
            assert.equal(after['DB1.a'].status, 'ok');
            assert.equal(after['DB1.late'].status, 'ok');
            assert.deepEqual(state.explores, ['DB1', 'DB1']);
            assert.equal(state.clearBrowseStateCalls, 1);
            assert.equal(node._warnings.length, 1);
        });

        it(`a write follows a PLC program change on the stale-address answer of ${plc}`, async () => {
            const node = buildEndpoint();
            const catalog = { DB1: [flatSymbol('DB1.a', 0x1, '8A0E0001.A')] };
            const writes = [];
            const { client, state } = makeClient(catalog, {
                async writeValues(addresses) {
                    writes.push(addresses.map((a) => a.getAccessString()));
                    return { errors: [writes.length === 1 ? staleCode : 0n] };
                }
            });
            node.client = client;
            await node.resolveAndRead(['DB1.a']);

            // TIA download moved DB1.a.
            catalog.DB1 = [flatSymbol('DB1.a', 0x2, '8A0E0001.B')];
            const result = await node.resolveAndWrite([
                { name: 'DB1.a', address: 'DB1.a', datatype: 'Int', value: 7 }
            ]);

            assert.equal(result['DB1.a'].status, 'ok');
            assert.deepEqual(writes, [['8A0E0001.A'], ['8A0E0001.B']]);
            assert.deepEqual(state.explores, ['DB1', 'DB1']);
            assert.equal(node._warnings.length, 1);
        });
    }

    // A PLC error code that was never observed on a PLC.
    const UNKNOWN_PLC_ERROR = 0x8123456700000001n;

    it('a deleted variable is reported as missing at once (S7-1200)', async () => {
        const node = buildEndpoint();
        const catalog = { DB1: [flatSymbol('DB1.a', 0x1, '8A0E0001.A'), flatSymbol('DB1.gone', 0x2, '8A0E0001.B')] };
        const { client, state } = makeClient(catalog, {
            async readValues(addresses) {
                const valid = new Set(catalog.DB1.map((s) => s.accessSequence));
                return {
                    values: addresses.map(() => 42),
                    errors: addresses.map((a) => (valid.has(a.getAccessString()) ? 0n : 0x814e88000962ff01n))
                };
            }
        });
        node.client = client;
        await node.resolveAndRead(['DB1.a', 'DB1.gone']);

        // TIA download removed DB1.gone.
        catalog.DB1 = [flatSymbol('DB1.a', 0x1, '8A0E0001.A')];
        const after = await node.resolveAndRead(['DB1.a', 'DB1.gone']);

        assert.equal(after['DB1.a'].status, 'ok');
        assert.match(after['DB1.gone'].error, /was not exported by explore of DB1/);
        assert.deepEqual(state.explores, ['DB1', 'DB1']);
        assert.equal(node._warnings.length, 1);

        // Missing now: further reads neither explore nor warn.
        await node.resolveAndRead(['DB1.a', 'DB1.gone']);
        assert.deepEqual(state.explores, ['DB1', 'DB1']);
        assert.equal(node._warnings.length, 1);
    });

    it('a deleted DB is reported as missing at once, other DBs are left alone (S7-1200)', async () => {
        const node = buildEndpoint();
        const catalog = {
            DB1: [flatSymbol('DB1.a', 0x1, '8A0E0001.A')],
            DB13: [flatSymbol('DB13.x', 0x2, '8A0E000D.A'), flatSymbol('DB13.y', 0x3, '8A0E000D.B')]
        };
        const { client, state } = makeClient(catalog, {
            async readValues(addresses) {
                const valid = new Set(Object.values(catalog).flat().map((s) => s.accessSequence));
                return {
                    values: addresses.map(() => 42),
                    errors: addresses.map((a) => (valid.has(a.getAccessString()) ? 0n : 0x8020ab0019a2fff4n))
                };
            }
        });
        node.client = client;
        const symbols = ['DB1.a', 'DB13.x', 'DB13.y'];
        await node.resolveAndRead(symbols);
        assert.deepEqual(state.explores, ['DB1', 'DB13']);

        // TIA download removed DB13.
        delete catalog.DB13;
        const after = await node.resolveAndRead(symbols);

        assert.equal(after['DB1.a'].status, 'ok');
        assert.match(after['DB13.x'].error, /was not exported by explore of DB13/);
        assert.match(after['DB13.y'].error, /was not exported by explore of DB13/);
        assert.deepEqual(state.explores, ['DB1', 'DB13', 'DB13']);
        assert.equal(node._warnings.length, 1);

        // Missing now: further reads neither explore nor warn.
        await node.resolveAndRead(symbols);
        assert.deepEqual(state.explores, ['DB1', 'DB13', 'DB13']);
        assert.equal(node._warnings.length, 1);

        // DB13 downloaded again: picked up once the missing entries expired.
        catalog.DB13 = [flatSymbol('DB13.x', 0x4, '8A0E000D.C'), flatSymbol('DB13.y', 0x5, '8A0E000D.D')];
        await withClockOffset(MISSING_TTL_MS + 1000, async () => {
            const back = await node.resolveAndRead(symbols);
            assert.equal(back['DB13.x'].status, 'ok');
            assert.equal(back['DB13.y'].status, 'ok');
        });
        assert.equal(node._warnings.length, 1);
    });

    it('a moved symbol is healed within the same read, whatever the PLC error code is', async () => {
        const node = buildEndpoint();
        const catalog = { DB1: [flatSymbol('DB1.a', 0x1, '8A0E0001.A'), flatSymbol('DB1.moved', 0x2, '8A0E0001.B')] };
        const { client, state } = makeClient(catalog, {
            async readValues(addresses) {
                const valid = new Set(catalog.DB1.map((s) => s.accessSequence));
                return {
                    values: addresses.map(() => 42),
                    errors: addresses.map((a) => (valid.has(a.getAccessString()) ? 0n : UNKNOWN_PLC_ERROR))
                };
            }
        });
        node.client = client;
        await node.resolveAndRead(['DB1.a', 'DB1.moved']);

        // PLC program changed; this firmware answers with a code we do not know.
        catalog.DB1 = [flatSymbol('DB1.a', 0x1, '8A0E0001.A'), flatSymbol('DB1.moved', 0x2, '8A0E0001.C')];
        const healed = await node.resolveAndRead(['DB1.a', 'DB1.moved']);
        assert.equal(healed['DB1.a'].status, 'ok');
        assert.equal(healed['DB1.moved'].status, 'ok', 'healed within the same read');
        assert.deepEqual(state.explores, ['DB1', 'DB1']);
        assert.equal(node._warnings.length, 1);
        assert.match(node._warnings[0], /^Stale address on 1 symbol\(s\) — PLC program changed\./);
        assert.match(node._warnings[0], /0x8123456700000001\), error number 1/);
        assert.match(node._warnings[0], /DB1\.moved/);

        // Healthy again: nothing left to verify or to expire.
        await withClockOffset(60 * 60 * 1000, async () => {
            await node.resolveAndRead(['DB1.a', 'DB1.moved']);
        });
        assert.deepEqual(state.explores, ['DB1', 'DB1']);
        assert.equal(node._warnings.length, 1);
    });

    it('a deleted symbol is reported as missing at once, whatever the PLC error code is', async () => {
        const node = buildEndpoint();
        const catalog = { DB1: [flatSymbol('DB1.a', 0x1, '8A0E0001.A'), flatSymbol('DB1.gone', 0x2, '8A0E0001.B')] };
        const { client, state } = makeClient(catalog, {
            async readValues(addresses) {
                const valid = new Set(catalog.DB1.map((s) => s.accessSequence));
                return {
                    values: addresses.map(() => 42),
                    errors: addresses.map((a) => (valid.has(a.getAccessString()) ? 0n : UNKNOWN_PLC_ERROR))
                };
            }
        });
        node.client = client;
        await node.resolveAndRead(['DB1.a', 'DB1.gone']);

        catalog.DB1 = [flatSymbol('DB1.a', 0x1, '8A0E0001.A')];
        const result = await node.resolveAndRead(['DB1.a', 'DB1.gone']);
        assert.equal(result['DB1.a'].status, 'ok');
        assert.match(result['DB1.gone'].error, /was not exported by explore of DB1/);
        assert.deepEqual(state.explores, ['DB1', 'DB1']);
    });

    it('a PLC error that is not about the address costs one explore per backoff step', async () => {
        const node = buildEndpoint();
        const { client, state } = makeClient({ DB1: [flatSymbol('DB1.a', 0x1, '8A0E0001.A'), flatSymbol('DB1.bad', 0x2, '8A0E0001.B')] }, {
            async readValues(addresses) {
                state.reads++;
                return {
                    values: addresses.map(() => 42),
                    errors: addresses.map((a) => (a.getAccessString() === '8A0E0001.B' ? UNKNOWN_PLC_ERROR : 0n))
                };
            }
        });
        node.client = client;
        const readAt = (offsetMs) => withClockOffset(offsetMs, async () => {
            for (let i = 0; i < 5; i++) {
                const r = await node.resolveAndRead(['DB1.a', 'DB1.bad']);
                assert.equal(r['DB1.a'].status, 'ok');
                assert.match(r['DB1.bad'].error, /0x8123456700000001/);
            }
        });

        // First failure: verified once (explore 2), nothing changed, so the
        // read is not repeated and the error is returned.
        await readAt(0);
        assert.equal(state.explores.length, 2);
        assert.equal(state.reads, 5, 'no second read when the address did not change');

        // Backoff 10 s, 20 s, 40 s ... up to 5 minutes.
        await readAt(VERIFY_RETRY_BASE_MS - 1000);
        assert.equal(state.explores.length, 2);
        await readAt(VERIFY_RETRY_BASE_MS + 1000);
        assert.equal(state.explores.length, 3);
        await readAt(VERIFY_RETRY_BASE_MS + 1000 + 2 * VERIFY_RETRY_BASE_MS - 1000);
        assert.equal(state.explores.length, 3);
        await readAt(VERIFY_RETRY_BASE_MS + 1000 + 2 * VERIFY_RETRY_BASE_MS + 1000);
        assert.equal(state.explores.length, 4);

        let offset = 60 * 60 * 1000;
        await readAt(offset);
        const settled = state.explores.length;
        for (let step = 1; step <= 3; step++) {
            await readAt(offset + step * VERIFY_RETRY_MAX_MS - 1000);
        }
        assert.ok(state.explores.length - settled <= 3, 'at most one explore per 5 minutes in the long run');
        assert.equal(node._warnings.length, 0, 'an error that is not about the address is not reported as a program change');
    });

    it('another PLC error on the same DB is verified without waiting for the backoff of the first', async () => {
        const node = buildEndpoint();
        const OTHER_ERROR = 0x8222222200000002n;
        let errorOfB = UNKNOWN_PLC_ERROR;
        const { client, state } = makeClient({ DB1: [flatSymbol('DB1.b', 0x2, '8A0E0001.B')] }, {
            async readValues(addresses) {
                return { values: addresses.map(() => 42), errors: addresses.map(() => errorOfB) };
            }
        });
        node.client = client;

        await node.resolveAndRead(['DB1.b']);
        await node.resolveAndRead(['DB1.b']);
        assert.equal(state.explores.length, 2);

        // 6 s later the first error is still backed off (10 s); another
        // error is a new fact and is verified.
        await withClockOffset(6000, async () => {
            await node.resolveAndRead(['DB1.b']);
            assert.equal(state.explores.length, 2);
            errorOfB = OTHER_ERROR;
            await node.resolveAndRead(['DB1.b']);
            assert.equal(state.explores.length, 3);
            await node.resolveAndRead(['DB1.b']);
            assert.equal(state.explores.length, 3);
        });
    });

    it('parallel reads that fail with the same PLC error verify the DB once', async () => {
        const node = buildEndpoint();
        const catalog = { DB1: [flatSymbol('DB1.a', 0x1, '8A0E0001.A'), flatSymbol('DB1.b', 0x2, '8A0E0001.B')] };
        const { client, state } = makeClient(catalog, {
            async readValues(addresses) {
                const valid = new Set(catalog.DB1.map((s) => s.accessSequence));
                return {
                    values: addresses.map(() => 42),
                    errors: addresses.map((a) => (valid.has(a.getAccessString()) ? 0n : UNKNOWN_PLC_ERROR))
                };
            }
        });
        node.client = client;
        await node.resolveAndRead(['DB1.a', 'DB1.b']);

        catalog.DB1 = [flatSymbol('DB1.a', 0x1, '8A0E0001.C'), flatSymbol('DB1.b', 0x2, '8A0E0001.D')];
        const [ra, rb] = await Promise.all([node.resolveAndRead(['DB1.a']), node.resolveAndRead(['DB1.b'])]);

        assert.equal(ra['DB1.a'].status, 'ok');
        assert.equal(rb['DB1.b'].status, 'ok');
        assert.deepEqual(state.explores, ['DB1', 'DB1']);
    });

    it('the "PLC busy" answer during a download is not verified by an explore', async () => {
        const node = buildEndpoint();
        const { client, state } = makeClient({ DB1: [flatSymbol('DB1.a', 0x1, '8A0E0001.A')] }, {
            async readValues(addresses) {
                return { values: addresses.map(() => 42), errors: addresses.map(() => 0xaff4830002ecff9cn) };
            }
        });
        node.client = client;

        for (let i = 0; i < 5; i++) {
            const r = await node.resolveAndRead(['DB1.a']);
            assert.match(r['DB1.a'].error, /0xaff4830002ecff9c/);
        }
        assert.deepEqual(state.explores, ['DB1']);
        assert.equal(state.clearBrowseStateCalls, 0);
    });

    it('a verification whose explore fails returns the PLC error and backs off', async () => {
        const node = buildEndpoint();
        let exploreFails = false;
        const catalog = { DB1: [flatSymbol('DB1.a', 0x1, '8A0E0001.A')] };
        const { client, state } = makeClient(catalog, {
            async browseFull(options) {
                state.explores.push(options.scope.dbs[0]);
                if (exploreFails) throw new Error('explore failed');
                return { symbols: catalog.DB1, meta: {} };
            },
            async readValues(addresses) {
                return { values: addresses.map(() => 42), errors: addresses.map(() => UNKNOWN_PLC_ERROR) };
            }
        });
        node.client = client;
        await node.resolveAndRead(['DB1.a']).catch(() => {});
        const before = state.explores.length;

        exploreFails = true;
        await withClockOffset(VERIFY_RETRY_BASE_MS + 1000, async () => {
            const r = await node.resolveAndRead(['DB1.a']);
            assert.match(r['DB1.a'].error, /0x8123456700000001/, 'the PLC error is returned, the read does not reject');
        });
        assert.equal(state.explores.length, before + 1);
    });

    it('a write to a moved symbol is healed within the same call, whatever the PLC error code is', async () => {
        const node = buildEndpoint();
        const catalog = { DB1: [flatSymbol('DB1.a', 0x1, '8A0E0001.A')] };
        const writes = [];
        const { client, state } = makeClient(catalog, {
            async writeValues(addresses) {
                const valid = new Set(catalog.DB1.map((s) => s.accessSequence));
                writes.push(addresses.map((a) => a.getAccessString()));
                return { errors: addresses.map((a) => (valid.has(a.getAccessString()) ? 0n : UNKNOWN_PLC_ERROR)) };
            }
        });
        node.client = client;
        const tag = { name: 'DB1.a', address: 'DB1.a', datatype: 'Int', value: 7 };
        assert.equal((await node.resolveAndWrite([tag]))['DB1.a'].status, 'ok');

        catalog.DB1 = [flatSymbol('DB1.a', 0x1, '8A0E0001.C')];
        assert.equal((await node.resolveAndWrite([tag]))['DB1.a'].status, 'ok');
        assert.equal(state.explores.length, 2);
        assert.deepEqual(writes, [['8A0E0001.A'], ['8A0E0001.A'], ['8A0E0001.C']]);
        assert.match(node._warnings[0], /^Stale address on 1 write symbol\(s\) — PLC program changed\./);
    });

    it('a write the PLC refuses for another reason is not repeated', async () => {
        const node = buildEndpoint();
        const writes = [];
        const { client, state } = makeClient({ DB1: [flatSymbol('DB1.a', 0x1, '8A0E0001.A')] }, {
            async writeValues(addresses) {
                writes.push(addresses.map((a) => a.getAccessString()));
                return { errors: addresses.map(() => UNKNOWN_PLC_ERROR) };
            }
        });
        node.client = client;
        const tag = { name: 'DB1.a', address: 'DB1.a', datatype: 'Int', value: 7 };

        for (let i = 0; i < 3; i++) {
            assert.equal((await node.resolveAndWrite([tag]))['DB1.a'].status, 'error');
        }
        assert.equal(writes.length, 3, 'one write per call, no retry');
        assert.equal(state.explores.length, 2, 'verified once, then backed off');
    });

    it('a reconnect forgets the missing symbols but keeps resolved ones', async () => {
        const node = buildEndpoint();
        const realClient = node.client;
        const catalog = { DB1: [flatSymbol('DB1.a')] };
        const { client, state } = makeClient(catalog);
        node.client = client;

        await node.resolveAndRead(['DB1.a', 'DB1.late']);
        catalog.DB1.push(flatSymbol('DB1.late'));
        realClient.emit('connect');

        await node.resolveAndRead(['DB1.a']);
        assert.equal(state.explores.length, 1, 'resolved symbol survives the reconnect');

        const result = await node.resolveAndRead(['DB1.a', 'DB1.late']);
        assert.equal(result['DB1.late'].status, 'ok');
        assert.equal(state.explores.length, 2);
    });

    it('a manual explore that exports a missing symbol makes it readable at once', async () => {
        const node = buildEndpoint();
        const catalog = { DB1: [flatSymbol('DB1.a')] };
        const { client, state } = makeClient(catalog);
        node.client = client;

        await node.resolveAndRead(['DB1.late']);
        catalog.DB1.push(flatSymbol('DB1.late'));
        await node.browseFull({ scope: { everything: false, dbs: ['DB1'], areas: [] } });
        assert.equal(state.explores.length, 2);

        const result = await node.resolveAndRead(['DB1.late']);
        assert.equal(result['DB1.late'].status, 'ok');
        assert.equal(state.explores.length, 2, 'no further explore needed');
    });

    it('parallel reads on an empty cache share one explore per DB', async () => {
        const node = buildEndpoint();
        const { client, state } = makeClient({
            DB1: [flatSymbol('DB1.a'), flatSymbol('DB1.b')],
            DB2: [flatSymbol('DB2.x')]
        });
        node.client = client;

        const results = await Promise.all([
            node.resolveAndRead(['DB1.a']),
            node.resolveAndRead(['DB1.b', 'DB2.x']),
            node.resolveAndRead(['DB1.a', 'DB1.nope']),
            node.resolveAndRead(['DB2.x'])
        ]);

        assert.deepEqual([...state.explores].sort(), ['DB1', 'DB2']);
        assert.equal(results[0]['DB1.a'].status, 'ok');
        assert.equal(results[1]['DB2.x'].status, 'ok');
        assert.equal(results[2]['DB1.nope'].status, 'error');
        assert.equal(results[3]['DB2.x'].status, 'ok');
    });
});
