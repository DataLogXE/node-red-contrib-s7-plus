'use strict';

/**
 * Watch how the endpoint node copes with a PLC program change (TIA download)
 * while it reads symbols cyclically. Start it, change and download the PLC
 * program, and read the log: every status change of a symbol, every explore
 * the endpoint runs, every node warning ("Stale address ...") and every slow
 * or failed read cycle is printed with a timestamp.
 *
 * Runs the real endpoint node with a minimal Node-RED stub. Read-only unless
 * S7_WRITE is set.
 *
 * Usage: node test/scripts/live-program-change.js <host> <symbol[,symbol...]>
 * Env:   S7_INTERVAL   read interval in ms (default 500)
 *        S7_DURATION   stop after this many seconds (default 900)
 *        S7_WRITE      symbols to write a running counter (0..29999) to in
 *                      every cycle, comma-separated (use integer variables
 *                      that exist only for this test). A written symbol that
 *                      is also read is checked: the next read must return
 *                      the written value ("VERIFY" lines on a change)
 *        S7_VALUES     1 = print every value change of the read symbols that
 *                      are not written ("VALUE" lines; for variables with
 *                      constant, distinct values this shows a read from a
 *                      wrong address)
 *        S7_SUBSCRIBE  symbols to subscribe to, comma-separated; status
 *                      changes of the subscription and of each item are
 *                      logged, notifications are counted
 *        S7_SUB_CYCLE  subscription cycle in ms (default 500)
 *        S7_MARKERS    text file; every line appended to it while the script
 *                      runs is printed as "MARK <line>" (to note the moment
 *                      of a download in the log). The line "!reconnect"
 *                      makes the script drop the PLC connection once.
 *        S7_STOPFILE   the script stops as soon as this file exists
 *        S7_TIMEOUT    connect/request timeout in ms (default 10000)
 */

const fs = require('fs');
const path = require('path');

const list = (text) => (text || '').split(',').map((s) => s.trim()).filter(Boolean);

const HOST = process.env.S7_HOST || process.argv[2];
const SYMBOLS = list(process.env.S7_SYMBOLS || process.argv[3]);
const WRITE = list(process.env.S7_WRITE);
const SUBSCRIBE = list(process.env.S7_SUBSCRIBE);
const LOG_VALUES = process.env.S7_VALUES === '1';
const SUB_CYCLE_MS = parseInt(process.env.S7_SUB_CYCLE || '500', 10);
const SUB_GAP_MS = 5000;
if (!HOST || SYMBOLS.length === 0) {
    console.error('Usage: node test/scripts/live-program-change.js <host> <symbol[,symbol...]>');
    process.exit(1);
}
const INTERVAL_MS = parseInt(process.env.S7_INTERVAL || '500', 10);
const DURATION_S = parseInt(process.env.S7_DURATION || '900', 10);
const TIMEOUT_MS = parseInt(process.env.S7_TIMEOUT || '10000', 10);
const MARKERS = process.env.S7_MARKERS || '';
const STOPFILE = process.env.S7_STOPFILE || '';
const SLOW_MS = 250;
const HEARTBEAT_MS = 30000;

function stamp() {
    const d = new Date();
    const p = (n, w = 2) => String(n).padStart(w, '0');
    return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}

function out(kind, text) {
    console.log(`${stamp()} ${kind.padEnd(8)} ${text}`);
}

function show(value) {
    const text = typeof value === 'bigint'
        ? `${value}n`
        : JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? `${v}n` : v));
    return text && text.length > 40 ? `${text.slice(0, 37)}...` : text;
}

// Status of one symbol without its (changing) value.
function signature(entry) {
    if (!entry) return 'no result';
    if (entry.status === 'ok') return `ok (${typeof entry.value})`;
    return `error: ${entry.error}`;
}

function openEndpoint() {
    let Ctor;
    const handlers = {};
    const RED = {
        settings: { s7PlusEndpointLogConnection: false },
        nodes: {
            createNode(node) {
                node.status = () => {};
                node.warn = (m) => out('WARN', String(m));
                node.log = (m) => out('LOG', String(m));
                node.error = (m) => out('ERROR', String(m));
                node.on = (event, fn) => { handlers[event] = fn; };
            },
            registerType(_name, ctor) { Ctor = ctor; }
        },
        auth: { needsPermission: () => (_req, _res, next) => next && next() },
        httpAdmin: { post: () => {} }
    };
    require(path.join('..', '..', 'nodes', 's7complus-endpoint'))(RED);
    const node = new Ctor({ id: 'live-program-change', address: HOST, timeout: TIMEOUT_MS });
    node._close = () => new Promise((resolve) => handlers.close(false, resolve));
    return node;
}

async function main() {
    out('START', `${HOST}, read ${SYMBOLS.length}, write ${WRITE.length}, subscribe ${SUBSCRIBE.length} symbol(s), `
        + `every ${INTERVAL_MS} ms, max ${DURATION_S} s`);
    const node = openEndpoint();

    let explores = 0;
    const clientBrowseFull = node.client.browseFull.bind(node.client);
    node.client.browseFull = async (options) => {
        const n = ++explores;
        const scope = options && options.scope
            ? [...(options.scope.dbs || []), ...(options.scope.areas || [])].join(',') || 'everything'
            : 'everything';
        const t0 = Date.now();
        try {
            const result = await clientBrowseFull(options);
            out('EXPLORE', `#${n} ${scope}: ${result.symbols.length} symbol(s), ${Date.now() - t0} ms`);
            return result;
        } catch (e) {
            out('EXPLORE', `#${n} ${scope}: FAILED after ${Date.now() - t0} ms: ${e.message}`);
            throw e;
        }
    };
    node.client.on('connect', () => out('CONNECT', 'connected'));
    node.client.on('disconnect', (info) => out('CONNECT', `disconnected ${info && info.reason ? info.reason : ''}`));

    await node.ensureConnected();
    const info = await node.getSessionInfo({ refreshLimits: false }).catch(() => null);
    if (info && info.plc) {
        out('PLC', [info.plc.deviceFamily, info.plc.firmware].filter(Boolean).join(' '));
    }

    // --- subscription (optional) ---
    const sub = { status: null, items: new Map(), count: 0, total: 0, lastDataAt: 0, gap: false };
    if (SUBSCRIBE.length) {
        await node.subscribe('live-program-change', SUBSCRIBE, { cycleMs: SUB_CYCLE_MS }, (event) => {
            if (event.type === 'status') {
                const unresolved = Object.keys(event.resolveErrors || {});
                const sig = event.state === 'subscribed'
                    ? `subscribed, ${event.itemCount} item(s)${unresolved.length ? `, unresolved: ${unresolved.join(', ')}` : ''}`
                    : `${event.state}${event.text ? `: ${event.text}` : ''}`;
                // Every "subscribed" is a subscription that was (re)created.
                if (sig !== sub.status || event.state === 'subscribed') {
                    out('SUB', sig);
                    sub.status = sig;
                }
                if (event.state === 'subscribed') {
                    sub.items.clear();
                    sub.lastDataAt = Date.now();
                }
                return;
            }
            if (event.type !== 'data' || !event.refToName) return;
            if (sub.gap) {
                out('SUBDATA', `notifications resumed after ${((Date.now() - sub.lastDataAt) / 1000).toFixed(1)} s`);
                sub.gap = false;
            }
            sub.count++;
            sub.total++;
            sub.lastDataAt = Date.now();
            for (const [ref, info] of event.refToName) {
                let sig = null;
                if (event.noti.values.has(ref)) sig = 'value';
                else if (event.noti.errors.has(ref)) sig = `error 0x${event.noti.errors.get(ref).toString(16)}`;
                if (sig && sub.items.get(info.name) !== sig) {
                    out('SUBDATA', `${info.name}: ${sub.items.has(info.name) ? `${sub.items.get(info.name)} -> ` : ''}${sig}`);
                    sub.items.set(info.name, sig);
                }
            }
        });
    }

    const last = new Map();
    const lastWrite = new Map();
    const lastValue = new Map();   // symbol -> last read value (S7_VALUES)
    const written = new Map();     // symbol -> value of the last successful write
    const verified = new Map();    // symbol -> 'ok' | 'mismatch'
    let lastWriteFailure = null;
    let writeCounter = 0;
    let lastFailure = null;
    let markerOffset = 0;
    if (MARKERS && fs.existsSync(MARKERS)) markerOffset = fs.statSync(MARKERS).size;
    const stats = { cycles: 0, failed: 0, slow: 0, maxMs: 0, sumMs: 0 };
    const started = Date.now();
    let nextHeartbeat = started + HEARTBEAT_MS;

    function readMarkers() {
        if (!MARKERS || !fs.existsSync(MARKERS)) return;
        const size = fs.statSync(MARKERS).size;
        if (size <= markerOffset) return;
        const fd = fs.openSync(MARKERS, 'r');
        const buf = Buffer.alloc(size - markerOffset);
        fs.readSync(fd, buf, 0, buf.length, markerOffset);
        fs.closeSync(fd);
        markerOffset = size;
        const text = buf.toString('utf8').replace(/\u0000/g, '').replace(/^\uFEFF/, '');
        for (const line of text.split(/\r?\n/)) {
            const mark = line.trim();
            if (!mark) continue;
            if (mark === '!reconnect') {
                out('CMD', 'dropping the PLC connection');
                try { node.client.forceDisconnect('test-reconnect'); } catch (e) { out('CMD', `failed: ${e.message}`); }
            } else {
                out('MARK', mark);
            }
        }
    }

    function summary() {
        const ok = SYMBOLS.filter((s) => (last.get(s) || '').startsWith('ok')).length;
        const avg = stats.cycles ? (stats.sumMs / stats.cycles).toFixed(1) : '-';
        let text = `${stats.cycles} cycle(s), ${stats.failed} failed, ${stats.slow} slow, `
            + `avg ${avg} ms, max ${stats.maxMs.toFixed(0)} ms, ${explores} explore(s), ${ok}/${SYMBOLS.length} symbol(s) ok`;
        if (WRITE.length) {
            const wok = WRITE.filter((s) => lastWrite.get(s) === 'ok').length;
            text += `, ${wok}/${WRITE.length} write(s) ok`;
        }
        if (SUBSCRIBE.length) {
            text += `, ${sub.count} notification(s) since last report (${sub.total} total)`;
            sub.count = 0;
        }
        // Started with "node --expose-gc" the heap is measured after a full
        // collection, which shows a slow leak within minutes.
        if (typeof global.gc === 'function') global.gc();
        const mem = process.memoryUsage();
        text += `, rss ${(mem.rss / 1048576).toFixed(1)} MB, heap ${(mem.heapUsed / 1048576).toFixed(2)} MB`;
        return text;
    }

    while (Date.now() - started < DURATION_S * 1000) {
        if (STOPFILE && fs.existsSync(STOPFILE)) {
            out('STOP', 'stop file found');
            break;
        }
        readMarkers();

        const explBefore = explores;
        const t0 = process.hrtime.bigint();
        let result = null;
        let failure = null;
        try {
            result = await node.resolveAndRead(SYMBOLS);
        } catch (e) {
            failure = e.message || String(e);
        }
        const ms = Number(process.hrtime.bigint() - t0) / 1e6;
        stats.cycles++;
        stats.sumMs += ms;
        stats.maxMs = Math.max(stats.maxMs, ms);

        if (failure) {
            stats.failed++;
            if (failure !== lastFailure) out('READFAIL', `${failure} (${ms.toFixed(0)} ms)`);
        } else {
            if (lastFailure) out('READ', `reads work again (${ms.toFixed(0)} ms)`);
            for (const s of SYMBOLS) {
                const sig = signature(result[s]);
                if (last.get(s) !== sig) {
                    const value = result[s] && result[s].status === 'ok' ? ` value ${show(result[s].value)}` : '';
                    out('SYMBOL', `${s}: ${last.has(s) ? `${last.get(s)} -> ` : ''}${sig}${value}`);
                    last.set(s, sig);
                }
                if (!result[s] || result[s].status !== 'ok') continue;
                const value = show(result[s].value);
                if (written.has(s)) {
                    const expected = show(written.get(s));
                    const state = value === expected ? 'ok' : 'mismatch';
                    if (verified.get(s) !== state) {
                        out('VERIFY', state === 'ok'
                            ? `${s}: read returns the written value (${value})`
                            : `${s}: read ${value}, last written ${expected}`);
                        verified.set(s, state);
                    }
                } else if (LOG_VALUES && !WRITE.includes(s)) {
                    if (lastValue.has(s) && lastValue.get(s) !== value) {
                        out('VALUE', `${s}: ${lastValue.get(s)} -> ${value}`);
                    }
                    lastValue.set(s, value);
                }
            }
        }
        lastFailure = failure;

        if (WRITE.length) {
            writeCounter = (writeCounter + 1) % 30000;
            let writeFailure = null;
            try {
                const answer = await node.resolveAndWrite(
                    WRITE.map((s) => ({ name: s, address: s, value: writeCounter }))
                );
                for (const s of WRITE) {
                    const sig = answer[s] && answer[s].status === 'ok'
                        ? 'ok'
                        : `error: ${answer[s] ? answer[s].error : 'no result'}`;
                    if (sig === 'ok') written.set(s, writeCounter);
                    else written.delete(s);
                    if (lastWrite.get(s) !== sig) {
                        out('WRITE', `${s}: ${lastWrite.has(s) ? `${lastWrite.get(s)} -> ` : ''}${sig} (value ${writeCounter})`);
                        lastWrite.set(s, sig);
                    }
                }
            } catch (e) {
                writeFailure = e.message || String(e);
                written.clear();
                if (writeFailure !== lastWriteFailure) out('WRITEFAIL', writeFailure);
            }
            if (lastWriteFailure && !writeFailure) out('WRITE', 'writes work again');
            lastWriteFailure = writeFailure;
        }

        if (SUBSCRIBE.length && sub.status && sub.status.startsWith('subscribed') && !sub.gap
            && Date.now() - sub.lastDataAt > SUB_GAP_MS) {
            out('SUBGAP', `no notification for ${SUB_GAP_MS / 1000} s`);
            sub.gap = true;
        }

        if (ms > SLOW_MS) {
            stats.slow++;
            out('SLOW', `read cycle ${ms.toFixed(0)} ms, ${explores - explBefore} explore(s)`);
        }
        if (Date.now() >= nextHeartbeat) {
            out('ALIVE', summary());
            nextHeartbeat = Date.now() + HEARTBEAT_MS;
        }
        await new Promise((resolve) => setTimeout(resolve, Math.max(0, INTERVAL_MS - ms)));
    }

    readMarkers();
    out('END', summary());
    await node._close();
    process.exit(0);
}

main().catch((e) => {
    out('FATAL', e && e.stack ? e.stack : String(e));
    process.exit(1);
});
