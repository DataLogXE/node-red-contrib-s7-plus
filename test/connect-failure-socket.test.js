'use strict';

/**
 * A connect attempt that fails after the TCP connection is open has to
 * close that connection. Found on a Raspberry Pi under load: every attempt
 * that timed out in the TLS handshake or in CreateObject left its socket
 * established, 46 of them filled the connection resources of an S7-1200 and
 * the PLC refused every new client.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const net = require('net');

const S7Transport = require('../lib/s7plus/transport/s7-transport');
const { S7CommPlusClient } = require('../lib/s7plus/client');

/**
 * A PLC that accepts TCP and COTP and then stays silent (as an overloaded
 * or busy peer looks to the client).
 * @returns {Promise<{port: number, accepted: () => number, open: () => number, close: () => Promise<void>}>}
 */
async function silentPlc() {
    const sockets = new Set();
    let accepted = 0;
    const server = net.createServer((sock) => {
        accepted++;
        sockets.add(sock);
        sock.on('close', () => sockets.delete(sock));
        sock.on('error', () => { /* reset by the client */ });
        sock.once('data', () => {
            // COTP connection confirm, TPDU size 1024.
            const body = Buffer.from([0x09, 0xd0, 0x00, 0x01, 0x00, 0x02, 0x00, 0xc0, 0x01, 0x0a]);
            const tpkt = Buffer.from([0x03, 0x00, 0x00, 4 + body.length]);
            sock.write(Buffer.concat([tpkt, body]));
        });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return {
        port: server.address().port,
        accepted: () => accepted,
        open: () => sockets.size,
        close: async () => {
            for (const sock of sockets) sock.destroy();
            await new Promise((resolve) => server.close(resolve));
        }
    };
}

async function waitFor(condition, timeoutMs = 2000) {
    const end = Date.now() + timeoutMs;
    while (!condition() && Date.now() < end) {
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return condition();
}

describe('failed connect closes its TCP connection', () => {
    it('a connect that gets no answer after COTP leaves no socket on the PLC', async () => {
        const plc = await silentPlc();
        const client = new S7CommPlusClient();
        try {
            await assert.rejects(client.connect('127.0.0.1', '', '', 150, plc.port));
            assert.equal(plc.accepted(), 1);
            assert.ok(await waitFor(() => plc.open() === 0), 'the PLC side of the failed attempt is closed');
            assert.equal(client.connected, false);
        } finally {
            client.forceDisconnect('test-end');
            await plc.close();
        }
    });

    it('repeated failed connects do not pile up connections', async () => {
        const plc = await silentPlc();
        const client = new S7CommPlusClient();
        try {
            for (let i = 0; i < 4; i++) {
                await assert.rejects(client.connect('127.0.0.1', '', '', 100, plc.port));
                assert.ok(plc.open() <= 1, `at most the attempt that just failed is still closing (open: ${plc.open()})`);
            }
            assert.equal(plc.accepted(), 4);
            assert.ok(await waitFor(() => plc.open() === 0), 'no connection is left on the PLC');
        } finally {
            client.forceDisconnect('test-end');
            await plc.close();
        }
    });

    it('a disconnect while the TCP connection is still being opened closes it', async () => {
        const plc = await silentPlc();
        const transport = new S7Transport();
        transport.setTimeouts(500);
        transport.setConnectionParams('127.0.0.1', 0x0600, Buffer.from('SIMATIC-ROOT-HMI'), plc.port);
        try {
            const connecting = transport.connect();
            transport.disconnect();
            assert.notEqual(await connecting, 0);
            await new Promise((resolve) => setTimeout(resolve, 50));
            assert.equal(plc.open(), 0);
            assert.ok(!transport.connected);
        } finally {
            transport.disconnect();
            await plc.close();
        }
    });

    it('a transport that is connected again closes the socket it had', async () => {
        const plc = await silentPlc();
        const transport = new S7Transport();
        transport.setTimeouts(500);
        transport.setConnectionParams('127.0.0.1', 0x0600, Buffer.from('SIMATIC-ROOT-HMI'), plc.port);
        try {
            assert.equal(await transport.connect(), 0);
            assert.equal(await transport.connect(), 0);
            assert.equal(plc.accepted(), 2);
            assert.ok(await waitFor(() => plc.open() === 1), 'only the second connection is open');
        } finally {
            transport.disconnect();
            await plc.close();
        }
    });
});

describe('a closed endpoint opens no connection', () => {
    function buildEndpoint() {
        let Ctor;
        const handlers = {};
        const RED = {
            settings: {},
            nodes: {
                createNode(node) {
                    node.status = () => {};
                    node.warn = () => {};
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
        const node = new Ctor({ id: 'ep', address: '', timeout: 5000 });
        return { node, close: () => new Promise((resolve) => handlers.close(false, resolve)) };
    }

    function fakeClient(extras = {}) {
        const state = { connects: 0, forceDisconnects: [] };
        const client = {
            connected: false,
            socketAlive: false,
            async connect() { state.connects++; client.connected = true; client.socketAlive = true; return 0; },
            forceDisconnect(reason) { state.forceDisconnects.push(reason); client.connected = false; client.socketAlive = false; },
            ...extras
        };
        return { client, state };
    }

    it('ensureConnected is refused after close', async () => {
        const { node, close } = buildEndpoint();
        const { client, state } = fakeClient();
        node.client = client;
        await close();
        await assert.rejects(node.ensureConnected(), /Endpoint is closed/);
        await assert.rejects(node.ensureConnected(true), /Endpoint is closed/);
        assert.equal(state.connects, 0);
    });

    it('a read that loses its connection because the node is closed does not reconnect', async () => {
        const { node, close } = buildEndpoint();
        let failRead;
        const { client, state } = fakeClient({
            connected: true,
            socketAlive: true,
            readValues: () => new Promise((_resolve, reject) => { failRead = reject; })
        });
        node.client = client;
        const reading = node.readTags([{ name: 'a', address: '8A0E0001.A' }]);
        await new Promise((resolve) => setImmediate(resolve));
        await close();
        failRead(new Error('TCP: Client not connected (node-close)'));
        await assert.rejects(reading, /Endpoint is closed/);
        assert.equal(state.connects, 0);
    });

    it('a connect that completes after close is disconnected again', async () => {
        const { node, close } = buildEndpoint();
        let finishConnect;
        const { client, state } = fakeClient({
            connect: () => new Promise((resolve) => {
                finishConnect = () => { client.connected = true; client.socketAlive = true; resolve(0); };
            })
        });
        node.client = client;
        const connecting = node.ensureConnected();
        await new Promise((resolve) => setImmediate(resolve));
        await close();
        finishConnect();
        await assert.rejects(connecting, /Endpoint is closed/);
        assert.equal(client.connected, false);
        assert.deepEqual(state.forceDisconnects, ['node-close', 'node-close']);
    });
});
