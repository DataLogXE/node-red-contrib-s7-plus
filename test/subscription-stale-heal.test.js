'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { MISSING_TTL_MS } = require('../lib/s7plus/symbol-resolve-cache');

// An established subscription keeps the addresses it was created with. After
// a PLC program change (TIA download) the PLC answers the affected items
// with an error and sends no more values; the endpoint has to notice and
// create the subscription again from a fresh resolve.
describe('endpoint subscription stale-item heal', () => {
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

    function sym(name, accessSequence, computedCrc) {
        return { name, accessSequence, computedCrc, softdatatypeName: 'Int' };
    }

    // catalog: root -> flat symbols; mutable so a test can "download".
    function setup(catalog) {
        const node = buildEndpoint();
        node.client._connected = true;
        Object.defineProperty(node.client, 'socketAlive', { get: () => true, configurable: true });
        const state = { explores: [], created: [], deleted: [], events: [] };
        node.client.browseFull = async (options) => {
            const root = options.scope.dbs[0] || options.scope.areas[0];
            state.explores.push(root);
            return { symbols: catalog[root] || [], meta: {} };
        };
        node.client.deleteSubscription = async (id) => { state.deleted.push(id); };
        node.client.createSubscription = async (opts) => {
            const id = state.created.length + 1;
            state.created.push(opts.items.map((it) => ({
                name: it.name,
                address: it.address.getAccessString(),
                crc: it.address.symbolCrc >>> 0
            })));
            const refToName = new Map(opts.items.map((it, i) => [i + 1, { name: it.name, datatype: it.datatype }]));
            return { subscriptionObjectId: id, refToName };
        };
        node._onEvent = (e) => state.events.push(e);
        return { node, state };
    }

    function refOf(record, name) {
        for (const [ref, info] of record.refToName) {
            if (info.name === name) return ref;
        }
        throw new Error(`no item ${name}`);
    }

    function notify(node, record, { errors = {}, values = {} }) {
        node.client.emit('notification', {
            subscriptionId: record.subscriptionObjectId,
            seqNum: 1,
            values: new Map(Object.entries(values).map(([name, v]) => [refOf(record, name), v])),
            errors: new Map(Object.entries(errors).map(([name, code]) => [refOf(record, name), code]))
        });
    }

    // Run the check the debounce timer / watchdog would run.
    async function runCheck(node) {
        if (node._staleCheckTimer) {
            clearTimeout(node._staleCheckTimer);
            node._staleCheckTimer = null;
        }
        await node._retryFailedSubscriptions();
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

    const lastStatus = (state) => state.events.filter((e) => e.type === 'status').pop();

    it('recreates the subscription when an item reports an error and its SymbolCRC changed', async () => {
        const catalog = { DB1: [sym('DB1.a', '8A0E0001.A', 0x1), sym('DB1.w', '8A0E0001.B', 0x2)] };
        const { node, state } = setup(catalog);
        const record = await node.subscribe('owner1', ['DB1.a', 'DB1.w'], { cycleMs: 500 }, node._onEvent);
        assert.equal(record.subscriptionObjectId, 1);

        // TIA download: DB1.w changed its type (same address, new CRC).
        catalog.DB1 = [sym('DB1.a', '8A0E0001.A', 0x1), sym('DB1.w', '8A0E0001.B', 0x22)];
        notify(node, record, { errors: { 'DB1.w': 0x13n } });
        assert.ok(node._staleCheckTimer, 'a check is armed');
        await runCheck(node);

        assert.deepEqual(state.deleted, [1]);
        assert.equal(record.subscriptionObjectId, 2);
        assert.deepEqual(state.created[1], [
            { name: 'DB1.a', address: '8A0E0001.A', crc: 0x1 },
            { name: 'DB1.w', address: '8A0E0001.B', crc: 0x22 }
        ]);
        assert.equal(node._warnings.length, 1);
        assert.match(node._warnings[0], /Stale subscription item\(s\) on 1 symbol\(s\).*DB1\.w/);
        assert.equal(lastStatus(state).state, 'subscribed');
        assert.equal(lastStatus(state).itemCount, 2);

        // Healthy again: nothing further happens.
        notify(node, record, { values: { 'DB1.w': 5 } });
        await runCheck(node);
        assert.equal(state.created.length, 2);
    });

    it('drops a deleted symbol from the subscription and takes it back when it returns', async () => {
        const catalog = { DB1: [sym('DB1.a', '8A0E0001.A', 0x1), sym('DB1.gone', '8A0E0001.B', 0x2)] };
        const { node, state } = setup(catalog);
        const record = await node.subscribe('owner1', ['DB1.a', 'DB1.gone'], { cycleMs: 500 }, node._onEvent);

        catalog.DB1 = [sym('DB1.a', '8A0E0001.A', 0x1)];
        notify(node, record, { errors: { 'DB1.gone': 0x13n } });
        await runCheck(node);

        assert.equal(record.subscriptionObjectId, 2);
        assert.deepEqual(state.created[1].map((it) => it.name), ['DB1.a']);
        assert.deepEqual(Object.keys(lastStatus(state).resolveErrors), ['DB1.gone']);

        // Still gone after many checks: they stay frequent (no growing
        // backoff) and cost no explore while the symbol is cached as missing.
        const explores = state.explores.length;
        for (let i = 0; i < 8; i++) {
            record.nextEstablishRetryAt = 0;
            await node._retryFailedSubscriptions();
        }
        assert.equal(state.created.length, 2);
        assert.equal(state.explores.length, explores);
        assert.ok(record.nextEstablishRetryAt - Date.now() <= 10000);

        // Downloaded again (other address): picked up by the next re-probe
        // of the missing symbol.
        catalog.DB1 = [sym('DB1.a', '8A0E0001.A', 0x1), sym('DB1.gone', '8A0E0001.C', 0x2)];
        await withClockOffset(MISSING_TTL_MS + 1000, async () => {
            await node._retryFailedSubscriptions();
        });
        assert.equal(record.subscriptionObjectId, 3);
        assert.deepEqual(state.created[2].map((it) => it.address), ['8A0E0001.A', '8A0E0001.C']);
        assert.deepEqual(lastStatus(state).resolveErrors, {});
    });

    it('re-establishes after the whole DB was deleted and downloaded again', async () => {
        const catalog = { DB1: [sym('DB1.a', '8A0E0001.A', 0x1), sym('DB1.b', '8A0E0001.B', 0x2)] };
        const { node, state } = setup(catalog);
        const record = await node.subscribe('owner1', ['DB1.a', 'DB1.b'], { cycleMs: 500 }, node._onEvent);

        delete catalog.DB1;
        notify(node, record, { errors: { 'DB1.a': 0x3n, 'DB1.b': 0x3n } });
        await runCheck(node);

        assert.deepEqual(state.deleted, [1]);
        assert.equal(record.subscriptionObjectId, 0);
        assert.equal(lastStatus(state).state, 'error');
        assert.match(lastStatus(state).text, /No resolvable symbols/);

        // Retries stay frequent and cost no explore.
        const explores = state.explores.length;
        for (let i = 0; i < 8; i++) {
            record.nextEstablishRetryAt = 0;
            await node._retryFailedSubscriptions();
        }
        assert.equal(record.subscriptionObjectId, 0);
        assert.equal(state.explores.length, explores);
        assert.ok(record.nextEstablishRetryAt - Date.now() <= 10000);

        // New DB with another layout.
        catalog.DB1 = [sym('DB1.b', '8A0E0001.A', 0x2), sym('DB1.a', '8A0E0001.B', 0x1)];
        await withClockOffset(MISSING_TTL_MS + 1000, async () => {
            await node._retryFailedSubscriptions();
        });
        assert.equal(record.subscriptionObjectId, 2);
        assert.deepEqual(state.created[1], [
            { name: 'DB1.a', address: '8A0E0001.B', crc: 0x1 },
            { name: 'DB1.b', address: '8A0E0001.A', crc: 0x2 }
        ]);
        assert.equal(lastStatus(state).state, 'subscribed');
    });

    it('retries an item in error once when its address did not change, then leaves the subscription alone', async () => {
        const catalog = { DB1: [sym('DB1.a', '8A0E0001.A', 0x1), sym('DB1.bad', '8A0E0001.B', 0x2)] };
        const { node, state } = setup(catalog);
        const record = await node.subscribe('owner1', ['DB1.a', 'DB1.bad'], { cycleMs: 500 }, node._onEvent);

        notify(node, record, { errors: { 'DB1.bad': 0x3n } });
        await runCheck(node);
        assert.equal(state.created.length, 2, 'one fresh subscription with the same address');

        // The PLC keeps rejecting the item: no subscription churn.
        notify(node, record, { errors: { 'DB1.bad': 0x3n } });
        await withClockOffset(10 * 60 * 1000, async () => {
            await runCheck(node);
        });
        assert.equal(state.created.length, 2);
        assert.equal(node._warnings.length, 1);

        // A value clears the memory of the retry: a later error is retried again.
        notify(node, record, { values: { 'DB1.bad': 1 } });
        notify(node, record, { errors: { 'DB1.bad': 0x3n } });
        await withClockOffset(20 * 60 * 1000, async () => {
            await runCheck(node);
        });
        assert.equal(state.created.length, 3);
    });

    it('spaces the checks of an item that keeps reporting errors', async () => {
        const catalog = { DB1: [sym('DB1.bad', '8A0E0001.B', 0x2)] };
        const { node, state } = setup(catalog);
        const record = await node.subscribe('owner1', ['DB1.bad'], { cycleMs: 500 }, node._onEvent);

        notify(node, record, { errors: { 'DB1.bad': 0x3n } });
        await runCheck(node);
        const exploresAfterFirst = state.explores.length;

        // New error right away: the next check waits for the backoff.
        notify(node, record, { errors: { 'DB1.bad': 0x3n } });
        await runCheck(node);
        await runCheck(node);
        assert.equal(state.explores.length, exploresAfterFirst);

        await withClockOffset(11000, async () => {
            await runCheck(node);
        });
        assert.equal(state.explores.length, exploresAfterFirst + 1);
    });

    it('a stale address detected by a read checks the subscriptions as well', async () => {
        const catalog = {
            DB1: [sym('DB1.a', '8A0E0001.A', 0x1), sym('DB1.moved', '8A0E0001.B', 0x2)],
            DB2: [sym('DB2.x', '8A0E0002.A', 0x7)]
        };
        const { node, state } = setup(catalog);
        node.client.readValues = async (addresses) => {
            const valid = new Set(Object.values(catalog).flat().map((s) => `${s.accessSequence}|${s.computedCrc}`));
            return {
                values: addresses.map(() => 42),
                errors: addresses.map((a) => (valid.has(`${a.getAccessString()}|${a.symbolCrc >>> 0}`) ? 0n : 0x8009890012c9ffefn))
            };
        };
        const moved = await node.subscribe('owner1', ['DB1.a', 'DB1.moved'], { cycleMs: 500 }, node._onEvent);
        const other = await node.subscribe('owner2', ['DB2.x'], { cycleMs: 500 }, () => {});
        await node.resolveAndRead(['DB1.moved']);

        // TIA download; the subscription items have static values, so no
        // notification tells about it. The read notices.
        catalog.DB1 = [sym('DB1.a', '8A0E0001.A', 0x1), sym('DB1.moved', '8A0E0001.C', 0x2)];
        const result = await node.resolveAndRead(['DB1.moved']);
        assert.equal(result['DB1.moved'].status, 'ok');
        assert.ok(node._staleCheckTimer, 'a check is armed');
        await runCheck(node);

        assert.equal(moved.subscriptionObjectId, 3, 'recreated');
        assert.deepEqual(state.created[2].map((it) => it.address), ['8A0E0001.A', '8A0E0001.C']);
        assert.equal(other.subscriptionObjectId, 2, 'unchanged symbols: subscription untouched');
        assert.deepEqual(state.deleted, [1]);
        // The check used the explore of the read's self-heal for DB1; only
        // DB2 (cleared with the rest of the cache) was explored for it.
        assert.deepEqual(state.explores, ['DB1', 'DB2', 'DB1', 'DB2']);
    });

    it('a program change a read finds behind an unknown PLC error checks the subscriptions as well', async () => {
        const catalog = {
            DB1: [sym('DB1.a', '8A0E0001.A', 0x1), sym('DB1.moved', '8A0E0001.B', 0x2)],
            DB2: [sym('DB2.x', '8A0E0002.A', 0x7)]
        };
        const { node, state } = setup(catalog);
        node.client.readValues = async (addresses) => {
            const valid = new Set(Object.values(catalog).flat().map((s) => `${s.accessSequence}|${s.computedCrc}`));
            return {
                values: addresses.map(() => 42),
                // A firmware whose stale-address code is not known.
                errors: addresses.map((a) => (valid.has(`${a.getAccessString()}|${a.symbolCrc >>> 0}`) ? 0n : 0x8123456700000001n))
            };
        };
        const moved = await node.subscribe('owner1', ['DB1.a', 'DB1.moved'], { cycleMs: 500 }, node._onEvent);
        const other = await node.subscribe('owner2', ['DB2.x'], { cycleMs: 500 }, () => {});
        await node.resolveAndRead(['DB1.moved']);

        catalog.DB1 = [sym('DB1.a', '8A0E0001.A', 0x1), sym('DB1.moved', '8A0E0001.C', 0x2)];
        const result = await node.resolveAndRead(['DB1.moved']);
        assert.equal(result['DB1.moved'].status, 'ok');
        assert.ok(node._staleCheckTimer, 'a check is armed');
        await runCheck(node);

        assert.equal(moved.subscriptionObjectId, 3, 'recreated');
        assert.deepEqual(state.created[2].map((it) => it.address), ['8A0E0001.A', '8A0E0001.C']);
        assert.equal(other.subscriptionObjectId, 2, 'unchanged symbols: subscription untouched');
        assert.deepEqual(state.deleted, [1]);
        // Only DB1 was verified by the read; the check reuses that explore
        // for DB1 and looks at DB2 for the other subscription.
        assert.deepEqual(state.explores, ['DB1', 'DB2', 'DB1', 'DB2']);
    });

    it('an item error with a code that was never seen is handled like any other', async () => {
        const catalog = { DB1: [sym('DB1.a', '8A0E0001.A', 0x1), sym('DB1.w', '8A0E0001.B', 0x2)] };
        const { node, state } = setup(catalog);
        const record = await node.subscribe('owner1', ['DB1.a', 'DB1.w'], { cycleMs: 500 }, node._onEvent);

        catalog.DB1 = [sym('DB1.a', '8A0E0001.A', 0x1), sym('DB1.w', '8A0E0001.D', 0x2)];
        notify(node, record, { errors: { 'DB1.w': 0x7fn } });
        await runCheck(node);

        assert.equal(record.subscriptionObjectId, 2);
        assert.deepEqual(state.created[1].map((it) => it.address), ['8A0E0001.A', '8A0E0001.D']);
    });

    it('a subscription the PLC refuses with an unknown code is retried with freshly resolved addresses', async () => {
        const catalog = { DB1: [sym('DB1.a', '8A0E0001.A', 0x1)] };
        const { node, state } = setup(catalog);
        // Addresses are cached by a read before the PLC program changes.
        node.client.readValues = async (addresses) => ({ values: addresses.map(() => 1), errors: addresses.map(() => 0n) });
        await node.resolveAndRead(['DB1.a']);

        catalog.DB1 = [sym('DB1.a', '8A0E0001.F', 0x9)];
        const create = node.client.createSubscription;
        node.client.createSubscription = async (opts) => {
            if (opts.items[0].address.getAccessString() !== '8A0E0001.F') {
                throw new Error('Subscription create failed (returnValue=0x8123456700000001)');
            }
            return create(opts);
        };
        const record = await node.subscribe('owner1', ['DB1.a'], { cycleMs: 500 }, node._onEvent);
        assert.equal(record.subscriptionObjectId, 0);
        assert.equal(lastStatus(state).state, 'error');
        assert.deepEqual(state.explores, ['DB1'], 'the first attempt used the cached address');

        await withClockOffset(11000, () => node._retryFailedSubscriptions());
        assert.deepEqual(state.explores, ['DB1', 'DB1'], 'the retry resolved the DB again');
        assert.equal(lastStatus(state).state, 'subscribed');
        assert.deepEqual(state.created[0], [{ name: 'DB1.a', address: '8A0E0001.F', crc: 0x9 }]);
    });

    it('a create that fails after a long wait for a missing symbol is retried after 10 s, not after 5 min', async () => {
        const catalog = { DB1: [sym('DB1.a', '8A0E0001.A', 0x1)] };
        const { node, state } = setup(catalog);
        const record = await node.subscribe('owner1', ['DB1.a', 'DB1.late'], { cycleMs: 500 }, node._onEvent);
        assert.equal(record.subscriptionObjectId, 1);
        assert.deepEqual(Object.keys(record.resolveErrors), ['DB1.late']);

        // The watchdog looks for the missing symbol every 10 s, for 15 min.
        let offset = 0;
        for (let i = 0; i < 90; i++) {
            offset += 10500;
            await withClockOffset(offset, () => node._retryFailedSubscriptions());
        }
        assert.equal(record.subscriptionObjectId, 1, 'the healthy subscription was left alone');

        // TIA download retypes DB1.a; the PLC answers the next create badly once.
        catalog.DB1 = [sym('DB1.a', '8A0E0001.A', 0x11)];
        const create = node.client.createSubscription;
        let failures = 1;
        node.client.createSubscription = async (opts) => {
            if (failures-- > 0) throw new Error('ISO: Invalid PDU');
            return create(opts);
        };
        offset += 10500;
        await withClockOffset(offset, async () => {
            notify(node, record, { errors: { 'DB1.a': 0x13n } });
            await runCheck(node);
            assert.equal(lastStatus(state).state, 'error');
            assert.equal(record.subscriptionObjectId, 0);
            assert.ok(record.nextEstablishRetryAt - Date.now() <= 10000,
                `first retry after 10 s (is ${Math.round((record.nextEstablishRetryAt - Date.now()) / 1000)} s)`);
        });

        offset += 10500;
        await withClockOffset(offset, () => node._retryFailedSubscriptions());
        assert.equal(lastStatus(state).state, 'subscribed');
        assert.ok(record.subscriptionObjectId > 1);
    });

    it('a known PLC limit error does not make the retry explore again', async () => {
        const catalog = { DB1: [sym('DB1.a', '8A0E0001.A', 0x1)] };
        const { node, state } = setup(catalog);
        let attempts = 0;
        const create = node.client.createSubscription;
        node.client.createSubscription = async (opts) => {
            if (++attempts === 1) throw new Error('Subscription create failed (returnValue=0xab3da6ff00000000)');
            return create(opts);
        };
        await node.subscribe('owner1', ['DB1.a'], { cycleMs: 500 }, node._onEvent);
        await withClockOffset(11000, () => node._retryFailedSubscriptions());
        assert.equal(lastStatus(state).state, 'subscribed');
        assert.deepEqual(state.explores, ['DB1']);
    });

    it('subscriptions on the same DB share the explore of a check', async () => {
        const catalog = { DB1: [sym('DB1.a', '8A0E0001.A', 0x1), sym('DB1.b', '8A0E0001.B', 0x2)] };
        const { node, state } = setup(catalog);
        const first = await node.subscribe('owner1', ['DB1.a'], { cycleMs: 500 }, () => {});
        const second = await node.subscribe('owner2', ['DB1.b'], { cycleMs: 500 }, () => {});
        assert.deepEqual(state.explores, ['DB1']);

        catalog.DB1 = [sym('DB1.a', '8A0E0001.C', 0x1), sym('DB1.b', '8A0E0001.D', 0x2)];
        notify(node, first, { errors: { 'DB1.a': 0x13n } });
        notify(node, second, { errors: { 'DB1.b': 0x13n } });
        await runCheck(node);

        assert.deepEqual(state.explores, ['DB1', 'DB1']);
        assert.deepEqual(state.created.slice(2).map((items) => items[0].address), ['8A0E0001.C', '8A0E0001.D']);
    });

    it('notices a stale item reported by the first notification when it arrives with the create response', async () => {
        const catalog = { DB1: [sym('DB1.a', '8A0E0001.A', 0x1)] };
        const { node, state } = setup(catalog);
        // Address cached before the PLC was loaded (connection was down).
        node.client.readValues = async (addresses) => ({ values: addresses.map(() => 1), errors: addresses.map(() => 0n) });
        await node.resolveAndRead(['DB1.a']);
        catalog.DB1 = [sym('DB1.a', '8A0E0001.A', 0x11)];

        // The PLC pushes the snapshot in the same TCP segment as the create
        // response: the endpoint does not know the object id yet.
        const create = node.client.createSubscription;
        node.client.createSubscription = async (opts) => {
            const result = await create(opts);
            const stale = opts.items[0].address.symbolCrc !== 0x11;
            node.client.emit('notification', {
                subscriptionId: result.subscriptionObjectId,
                seqNum: 1,
                values: stale ? new Map() : new Map([[1, 5]]),
                errors: stale ? new Map([[1, 0x13]]) : new Map()
            });
            return result;
        };
        const record = await node.subscribe('owner1', ['DB1.a'], { cycleMs: 500 }, node._onEvent);
        assert.equal(record.staleCheckPending, true);
        assert.ok(node._staleCheckTimer, 'a check is armed');
        await runCheck(node);

        assert.deepEqual(state.deleted, [1]);
        assert.equal(record.subscriptionObjectId, 2);
        assert.equal(state.created[1][0].crc, 0x11);
        assert.equal(record.staleCheckPending, false);
        assert.equal(record.erroredItems.size, 0);
    });

    it('a reconnect starts from scratch', async () => {
        const catalog = { DB1: [sym('DB1.bad', '8A0E0001.B', 0x2)] };
        const { node, state } = setup(catalog);
        const record = await node.subscribe('owner1', ['DB1.bad'], { cycleMs: 500 }, node._onEvent);
        notify(node, record, { errors: { 'DB1.bad': 0x3n } });
        await runCheck(node);
        notify(node, record, { errors: { 'DB1.bad': 0x3n } });
        assert.equal(record.staleCheckPending, true);

        node.client.emit('connect');
        await new Promise((resolve) => setImmediate(resolve));
        await node._subOpQueue.run('owner1', async () => {});

        assert.equal(record.staleCheckPending, false);
        assert.equal(record.staleCheckCount, 0);
        assert.equal(record.staleRetryKeys, null);
        assert.equal(state.created.length, 3);
    });
});
