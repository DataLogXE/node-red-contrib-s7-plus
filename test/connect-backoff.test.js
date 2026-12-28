'use strict';

/**
 * After a failed connect attempt only the reconnect timer starts the next
 * one. Before, every read or write that arrived while the PLC was not
 * reachable opened a connection of its own: a PLC that refuses or cannot
 * serve the client got a TLS handshake per read cycle.
 *
 * The watchdog gives failed subscriptions their retry also when cyclic
 * reads keep the client busy at every tick.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { S7CommPlusClient } = require('../lib/s7plus/client');

const flush = () => new Promise((resolve) => setImmediate(resolve));

/**
 * The real endpoint node on a Node-RED stub. The client is the real one
 * with connect() replaced, so the endpoint's own event handlers work.
 */
function buildEndpoint(t, address = '', connectFails = true) {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    const state = { connects: 0, connectFails, pings: 0, forceDisconnects: [], warnings: [] };
    t.mock.method(S7CommPlusClient.prototype, 'connect', async function () {
        state.connects++;
        if (state.connectFails) throw new Error('TCP: Connection Error');
        this._connected = true;
        return 0;
    });
    t.mock.method(S7CommPlusClient.prototype, 'forceDisconnect', function (reason) {
        state.forceDisconnects.push(reason);
        const was = this._connected;
        this._connected = false;
        if (was) this.emit('disconnect', { reason });
    });
    t.mock.method(S7CommPlusClient.prototype, 'ping', async () => { state.pings++; });

    let Ctor;
    const handlers = {};
    const RED = {
        settings: {},
        nodes: {
            createNode(node) {
                node.status = () => {};
                node.warn = (m) => { state.warnings.push(m); };
                node.log = () => {};
                node.error = () => {};
                node.on = (event, fn) => { handlers[event] = fn; };
            },
            registerType(_name, ctor) { Ctor = ctor; }
        },
        auth: { needsPermission: () => (_req, _res, next) => next && next() },
        httpAdmin: { post: () => {} }
    };
    require('../nodes/s7complus-endpoint')(RED);
    const node = new Ctor({ id: 'ep', address, timeout: 5000 });
    Object.defineProperty(node.client, 'socketAlive', { get() { return this._connected; }, configurable: true });
    t.after(() => new Promise((resolve) => handlers.close(false, resolve)));
    return { node, state };
}

describe('connect attempts while the PLC is not reachable', () => {
    it('calls during the backoff fail with the error of the last attempt and open no connection', async (t) => {
        const { node, state } = buildEndpoint(t);

        await assert.rejects(node.ensureConnected(), /TCP: Connection Error/);
        assert.equal(state.connects, 1);

        // A read cycle of 500 ms for a while: no further attempt.
        for (let i = 0; i < 10; i++) {
            await assert.rejects(node.ensureConnected(), /TCP: Connection Error/);
            await assert.rejects(node.ensureConnected(true), /TCP: Connection Error/);
        }
        assert.equal(state.connects, 1);
    });

    it('the reconnect timer makes the attempts, 1 s doubling to 30 s', async (t) => {
        const { node, state } = buildEndpoint(t);
        await assert.rejects(node.ensureConnected(), /TCP: Connection Error/);

        const attemptsAfter = [];
        for (const wait of [1000, 2000, 4000, 8000, 16000, 30000, 30000]) {
            t.mock.timers.tick(wait - 1);
            await flush();
            const before = state.connects;
            t.mock.timers.tick(1);
            await flush();
            attemptsAfter.push(state.connects - before);
        }
        assert.deepEqual(attemptsAfter, [1, 1, 1, 1, 1, 1, 1]);
        assert.equal(state.connects, 8);
    });

    it('the PLC is back: the next timer attempt connects and calls pass again', async (t) => {
        const { node, state } = buildEndpoint(t);
        await assert.rejects(node.ensureConnected(), /TCP: Connection Error/);

        state.connectFails = false;
        await assert.rejects(node.ensureConnected(), /TCP: Connection Error/, 'still inside the backoff');
        t.mock.timers.tick(1000);
        await flush();
        assert.equal(state.connects, 2);
        assert.equal(node.client.connected, true);
        await node.ensureConnected();
        assert.equal(state.connects, 2);

        // The backoff starts over after a success.
        state.connectFails = true;
        node.client.forceDisconnect('test');
        await assert.rejects(node.ensureConnected(), /TCP: Connection Error/);
        assert.equal(state.connects, 3);
        t.mock.timers.tick(1000);
        await flush();
        assert.equal(state.connects, 4);
    });

    it('a connection that was lost while online is reconnected by the next call at once', async (t) => {
        const { node, state } = buildEndpoint(t);
        state.connectFails = false;
        await node.ensureConnected();
        assert.equal(state.connects, 1);

        node.client._connected = false;
        node.client.emit('disconnect', { reason: 'socket-close' });

        await node.ensureConnected();
        assert.equal(state.connects, 2, 'no waiting for the reconnect timer');
    });

    it('a failed first connect of a deployed endpoint is retried by the timer only', async (t) => {
        const { node, state } = buildEndpoint(t, '192.0.2.1');
        await flush();
        assert.equal(state.connects, 1);

        await assert.rejects(node.ensureConnected(), /TCP: Connection Error/);
        assert.equal(state.connects, 1);
        t.mock.timers.tick(1000);
        await flush();
        assert.equal(state.connects, 2);
    });
});

describe('watchdog and subscription retries', () => {
    async function setup(t, lock) {
        const { node, state } = buildEndpoint(t, '192.0.2.1', false);
        await flush();
        assert.equal(node.client.connected, true);
        let retries = 0;
        node._retryFailedSubscriptions = async () => { retries++; };
        const now = Date.now();
        Object.defineProperty(node.client, 'userLockBusy', { get: () => lock.busy, configurable: true });
        Object.defineProperty(node.client, 'userOpStartedAt', { get: () => now - lock.opAgeMs, configurable: true });
        Object.defineProperty(node.client, 'lastResponseAt', { get: () => now - lock.silentMs, configurable: true });
        return { node, state, retries: () => retries };
    }

    it('idle client: ping, then the retries', async (t) => {
        const { node, state, retries } = await setup(t, { busy: false, opAgeMs: 0, silentMs: 0 });
        await node._watchdogTick();
        assert.equal(state.pings, 1);
        assert.equal(retries(), 1);
    });

    it('short operations keep the client busy at every tick: no ping, but the retries run', async (t) => {
        const { node, state, retries } = await setup(t, { busy: true, opAgeMs: 300, silentMs: 50 });
        for (let i = 0; i < 5; i++) await node._watchdogTick();
        assert.equal(state.pings, 0);
        assert.equal(retries(), 5);
    });

    it('one long operation: neither ping nor retries until it is done', async (t) => {
        const { node, state, retries } = await setup(t, { busy: true, opAgeMs: 25000, silentMs: 50 });
        await node._watchdogTick();
        assert.equal(state.pings, 0);
        assert.equal(retries(), 0);
        assert.deepEqual(state.forceDisconnects, []);
    });

    it('an operation without any answer for two minutes is still treated as a hang', async (t) => {
        const { node, state, retries } = await setup(t, { busy: true, opAgeMs: 130000, silentMs: 121000 });
        await node._watchdogTick();
        assert.deepEqual(state.forceDisconnects, ['watchdog-stuck']);
        assert.equal(retries(), 0);
        assert.equal(state.warnings.length, 1);
    });
});
