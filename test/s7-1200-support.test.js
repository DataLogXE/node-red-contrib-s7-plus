'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const tls = require('tls');
const { execFileSync } = require('child_process');
const os = require('os');

const S7Transport = require('../lib/s7plus/transport/s7-transport');
const { parseCcTpduSize, TLS_GROUPS } = S7Transport;
const { S7CommPlusClient, s7plusFragmentSize, secureCommHint } = require('../lib/s7plus/client');
const { parsePaom } = require('../lib/s7plus/session-info');

// COTP connection confirm without TPKT header:
// LI, 0xD0, dst-ref(2), src-ref(2), class, params...
function cc(params) {
    const body = Buffer.from([0x00, 0xd0, 0x00, 0x01, 0x00, 0x02, 0x00, ...params]);
    body[0] = body.length - 1;
    return body;
}

describe('COTP connection confirm: TPDU size', () => {
    it('reads 1024 (0x0a) as sent by S7-1500 / S7-1200', () => {
        assert.equal(parseCcTpduSize(cc([0xc0, 0x01, 0x0a, 0xc1, 0x02, 0x06, 0x00])), 1024);
    });

    it('finds the parameter after TSAP parameters', () => {
        const tsap = [...Buffer.from('SIMATIC-ROOT-HMI')];
        assert.equal(parseCcTpduSize(cc([0xc2, tsap.length, ...tsap, 0xc0, 0x01, 0x09])), 512);
    });

    it('returns null when the parameter is missing or invalid', () => {
        assert.equal(parseCcTpduSize(cc([0xc1, 0x02, 0x01, 0x00])), null);
        assert.equal(parseCcTpduSize(cc([0xc0, 0x01, 0x20])), null);
        assert.equal(parseCcTpduSize(Buffer.from([0x02, 0xd0])), null);
    });

    it('does not read past a truncated parameter', () => {
        assert.equal(parseCcTpduSize(cc([0xc0, 0x05, 0x0a])), null);
    });
});

describe('S7Transport.connect: negotiated TPDU size', () => {
    const net = require('net');
    async function connectTo(ccParams) {
        const server = net.createServer((sock) => {
            sock.once('data', () => {
                const body = cc(ccParams);
                const tpkt = Buffer.from([0x03, 0x00, 0x00, 0x00]);
                tpkt.writeUInt16BE(4 + body.length, 2);
                sock.write(Buffer.concat([tpkt, body]));
            });
        });
        await new Promise((r) => server.listen(0, '127.0.0.1', r));
        const t = new S7Transport();
        t.setTimeouts(1000);
        t.setConnectionParams('127.0.0.1', 0x0600, Buffer.from('SIMATIC-ROOT-HMI'), server.address().port);
        try {
            const res = await t.connect();
            return { res, tpduSize: t.tpduSize };
        } finally {
            t.disconnect();
            server.close();
        }
    }

    it('uses the smaller TPDU size from the connection confirm', async () => {
        const { res, tpduSize } = await connectTo([0xc0, 0x01, 0x09]);
        assert.equal(res, 0);
        assert.equal(tpduSize, 512);
    });

    it('never goes above the proposed 1024 bytes', async () => {
        const { tpduSize } = await connectTo([0xc0, 0x01, 0x0b]);
        assert.equal(tpduSize, 1024);
    });

    it('keeps 1024 bytes when the PLC sends no TPDU size', async () => {
        const { tpduSize } = await connectTo([]);
        assert.equal(tpduSize, 1024);
    });
});

describe('S7CommPlus fragment size', () => {
    it('keeps the 1024-byte TPDU value used so far', () => {
        assert.equal(s7plusFragmentSize(1024), 987);
        assert.equal(s7plusFragmentSize(undefined), 987);
    });

    it('shrinks with a smaller negotiated TPDU', () => {
        assert.equal(s7plusFragmentSize(512), 475);
    });

    it('splits a request by the transport TPDU size', () => {
        const client = new S7CommPlusClient();
        const sent = [];
        client._transport.tpduSize = 512;
        client._transport.send = (p) => sent.push(p);
        client._sendS7plusPdu(Buffer.alloc(1200, 0x55), 3);
        assert.deepEqual(sent.map((p) => p.length), [4 + 475, 4 + 475, 4 + 250 + 4]);
        // Encrypted, each packet still fits one 512-byte TPDU.
        for (const p of sent) assert.ok(p.length + 4 + 3 + 5 + 17 <= 512);
    });
});

describe('TLS key exchange groups', () => {
    it('offers X25519 first and P-256 as fallback', () => {
        const groups = TLS_GROUPS.split(':');
        assert.equal(groups[0], 'X25519');
        assert.ok(groups.includes('P-256'));
    });

    it('completes a handshake with a TLS 1.3 server that only has P-256', async (t) => {
        let dir;
        try {
            dir = fs.mkdtempSync(path.join(os.tmpdir(), 's7p-tls-'));
            execFileSync('openssl', [
                'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes',
                '-keyout', path.join(dir, 'k.pem'), '-out', path.join(dir, 'c.pem'),
                '-days', '1', '-subj', '/CN=plc'
            ], { stdio: 'ignore' });
        } catch {
            t.skip('openssl CLI not available');
            return;
        }
        const server = tls.createServer({
            key: fs.readFileSync(path.join(dir, 'k.pem')),
            cert: fs.readFileSync(path.join(dir, 'c.pem')),
            ecdhCurve: 'P-256',
            minVersion: 'TLSv1.3'
        }, (s) => s.end());
        await new Promise((r) => server.listen(0, '127.0.0.1', r));
        const tryGroups = (ecdhCurve) => new Promise((resolve) => {
            const c = tls.connect({
                port: server.address().port, host: '127.0.0.1', ecdhCurve,
                minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3', rejectUnauthorized: false
            });
            c.on('secureConnect', () => { c.destroy(); resolve(true); });
            c.on('error', () => resolve(false));
        });
        try {
            assert.equal(await tryGroups('X25519'), false, 'X25519 alone fails');
            assert.equal(await tryGroups(TLS_GROUPS), true, 'TLS_GROUPS succeeds');
        } finally {
            server.close();
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('ClientHello still fits one 1024-byte TPDU', async () => {
        const { Duplex } = require('stream');
        let bytes = 0;
        const d = new Duplex({ read() {}, write(c, _e, cb) { bytes += c.length; cb(); } });
        const s = tls.connect({
            socket: d, minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3',
            ecdhCurve: TLS_GROUPS, rejectUnauthorized: false
        });
        s.on('error', () => {});
        await new Promise((r) => setTimeout(r, 100));
        s.destroy();
        assert.ok(bytes > 0 && bytes + 7 <= 1024, `ClientHello ${bytes} bytes`);
    });
});

describe('secure communication hint', () => {
    it('names the firmware requirements of both families', () => {
        const msg = secureCommHint('TLS/SSL: Error');
        assert.match(msg, /^TLS\/SSL: Error - /);
        assert.match(msg, /S7-1500 FW >= V2\.9/);
        assert.match(msg, /S7-1200 FW >= V4\.5/);
        assert.match(msg, /TIA Portal >= V17/);
    });
});

describe('PAOM of S7-1200 CPUs', () => {
    it('parses a firmware version with patch level', () => {
        const r = parsePaom('1;6ES7 214-1AG40-0XB0 ;V4.6.1');
        assert.equal(r.deviceFamily, 'S7-1200');
        assert.equal(r.firmware, 'V4.6.1');
    });

    it('parses S7-1200 G2 (firmware V1.x)', () => {
        const r = parsePaom('1;6ES7 212-1AE50-0XB0;V1.0');
        assert.equal(r.deviceFamily, 'S7-1200');
        assert.equal(r.deviceCode, '212');
        assert.equal(r.firmware, 'V1.0');
    });
});
