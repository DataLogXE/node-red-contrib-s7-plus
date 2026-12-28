'use strict';

/**
 * Time the symbol resolution of the endpoint node (Read / Write / Subscribe
 * with symbolic names) against a live PLC and check the cache policy of
 * lib/s7plus/symbol-resolve-cache.js end to end:
 *
 *   1. cold read            -> one scoped explore
 *   2. warm reads           -> no explore
 *   3. reads with a symbol the PLC does not have -> one explore, then none
 *   4. read 6 minutes later -> no explore (CRC-secured entries do not expire)
 *   5. PLC rejects a wrong SymbolCRC (the reason 4 is safe)
 *   6. parallel reads on an empty cache -> one shared explore
 *   7. stale cache entries  -> self-heal with one re-explore
 *
 * Runs the real endpoint node with a minimal Node-RED stub; read-only.
 *
 * Usage: node test/scripts/live-resolve-timing.js <host> [db] [count]
 * Env:   S7_HOST, S7_DB (default DB_TestSignals), S7_COUNT (default 20),
 *        S7_TIMEOUT (default 10000)
 */

const path = require('path');
const { isPlcBusyError, plcErrorNumber, ROOT_FRESH_MS } = require(path.join('..', '..', 'lib', 's7plus', 'symbol-resolve-cache'));

const HOST = process.env.S7_HOST || process.argv[2];
if (!HOST) {
    console.error('Usage: node test/scripts/live-resolve-timing.js <host> [db] [count]');
    process.exit(1);
}
const DB = process.env.S7_DB || process.argv[3] || 'DB_TestSignals';
const COUNT = parseInt(process.env.S7_COUNT || process.argv[4] || '20', 10);
const TIMEOUT_MS = parseInt(process.env.S7_TIMEOUT || '10000', 10);
const REPEATS = 10;

// Endpoint node on a minimal Node-RED stub. stats.explores counts the scoped
// explores the endpoint triggers; stats.corruptNextExplore makes the next
// explore hand out wrong SymbolCRCs (simulates a cache that went stale).
async function openEndpoint() {
    let Ctor;
    const handlers = {};
    const RED = {
        settings: { s7PlusEndpointLogConnection: false },
        nodes: {
            createNode(node) {
                node._warnings = [];
                node.status = () => {};
                node.warn = (m) => { node._warnings.push(m); };
                node.log = () => {};
                node.error = (m) => console.error('node.error:', m);
                node.on = (event, fn) => { handlers[event] = fn; };
            },
            registerType(_name, ctor) { Ctor = ctor; }
        },
        auth: { needsPermission: () => (_req, _res, next) => next && next() },
        httpAdmin: { post: () => {} }
    };
    require(path.join('..', '..', 'nodes', 's7complus-endpoint'))(RED);
    const node = new Ctor({ id: 'live-resolve-timing', address: HOST, timeout: TIMEOUT_MS });

    const stats = { explores: 0, corruptNextExplore: false };
    const clientBrowseFull = node.client.browseFull.bind(node.client);
    node.client.browseFull = async (options) => {
        stats.explores++;
        const result = await clientBrowseFull(options);
        if (stats.corruptNextExplore) {
            stats.corruptNextExplore = false;
            for (const s of result.symbols) {
                if (s.computedCrc) s.computedCrc = wrongCrc(s.computedCrc);
            }
        }
        return result;
    };

    await node.ensureConnected();
    return {
        node,
        stats,
        clientBrowseFull,
        close: () => new Promise((resolve) => handlers.close(false, resolve)),
        // Read via the endpoint; reports duration and explores it caused.
        async read(symbols) {
            const before = stats.explores;
            const t0 = process.hrtime.bigint();
            const result = await node.resolveAndRead(symbols);
            const ms = Number(process.hrtime.bigint() - t0) / 1e6;
            return { result, ms, explores: stats.explores - before };
        }
    };
}

function wrongCrc(crc) {
    return (crc ^ 0x5A5A5A5A) >>> 0;
}

function okCount(result, symbols) {
    return symbols.filter((s) => result[s] && result[s].status === 'ok').length;
}

function avg(values) {
    return values.reduce((a, b) => a + b, 0) / values.length;
}

function fmt(msValue) {
    return `${msValue.toFixed(1).padStart(8)} ms`;
}

let failures = 0;
function check(ok, text) {
    if (!ok) failures++;
    console.log(`   ${ok ? 'OK  ' : 'FAIL'} ${text}`);
}

async function main() {
    console.log(`\n=== symbol resolve timing: ${HOST}, ${DB}, ${COUNT} symbol(s) ===\n`);

    let ep = await openEndpoint();
    const info = await ep.node.getSessionInfo({ refreshLimits: false }).catch(() => null);
    if (info && info.plc) {
        console.log(`PLC: ${[info.plc.deviceFamily, info.plc.firmware].filter(Boolean).join(' ')}\n`);
    }

    // Symbol names straight from the client, so the endpoint cache stays cold.
    const catalog = await ep.clientBrowseFull({ scope: { everything: false, dbs: [DB], areas: [] } });
    const secured = catalog.symbols.filter((s) => s.computedCrc);
    const symbols = secured.slice(0, COUNT).map((s) => s.name);
    if (symbols.length === 0) {
        throw new Error(`${DB}: no symbols with SymbolCRC exported - pass an existing DB as 2nd argument`);
    }
    console.log(`${DB}: ${catalog.symbols.length} symbol(s) exported, ${secured.length} with SymbolCRC; reading ${symbols.length}\n`);
    const missing = `${DB}.___s7plus_missing_symbol___`;

    async function repeatRead(list) {
        const times = [];
        let explores = 0;
        for (let i = 0; i < REPEATS; i++) {
            const r = await ep.read(list);
            times.push(r.ms);
            explores += r.explores;
        }
        console.log(`   ${fmt(avg(times))} avg of ${REPEATS} (min ${Math.min(...times).toFixed(1)}, max ${Math.max(...times).toFixed(1)})`);
        return explores;
    }

    console.log('1) cold read');
    const cold = await ep.read(symbols);
    console.log(`   ${fmt(cold.ms)}`);
    check(cold.explores === 1, `one explore (${cold.explores})`);
    check(okCount(cold.result, symbols) === symbols.length, `all ${symbols.length} symbol(s) read`);

    console.log('2) warm reads');
    const warmExplores = await repeatRead(symbols);
    check(warmExplores === 0, `no explore (${warmExplores})`);

    console.log('3) reads with a symbol the PLC does not have');
    // Within ROOT_FRESH_MS the explore of step 1 would answer this read.
    await new Promise((resolve) => setTimeout(resolve, ROOT_FRESH_MS + 100));
    const withMissing = [...symbols, missing];
    const first = await ep.read(withMissing);
    console.log(`   ${fmt(first.ms)} first read`);
    check(first.explores === 1, `first read explores once (${first.explores})`);
    check(first.result[missing] && first.result[missing].status === 'error', 'missing symbol reported as error');
    check(okCount(first.result, symbols) === symbols.length, 'existing symbols still read');
    const repeatExplores = await repeatRead(withMissing);
    check(repeatExplores === 0, `repeated reads do not explore (${repeatExplores})`);

    console.log('4) read 6 minutes later (clock moved forward)');
    const realNow = Date.now;
    Date.now = () => realNow() + 6 * 60 * 1000;
    let later;
    try {
        later = await ep.read(symbols);
    } finally {
        Date.now = realNow;
    }
    console.log(`   ${fmt(later.ms)}`);
    check(later.explores === 0, `no explore (${later.explores})`);
    check(okCount(later.result, symbols) === symbols.length, 'all symbols read');

    console.log('5) PLC rejects a wrong SymbolCRC');
    const probe = secured[0];
    const wrong = await ep.node.readTags([{
        name: probe.name,
        address: probe.accessSequence,
        symbolCrc: wrongCrc(probe.computedCrc),
        datatype: probe.softdatatypeName
    }]);
    const wrongEntry = wrong[probe.name];
    console.log(`   ${probe.name}: ${wrongEntry.status}${wrongEntry.error ? ` (${wrongEntry.error})` : ''}`);
    check(wrongEntry.status === 'error', 'read with a wrong SymbolCRC fails');
    check(
        /^PLC: /.test(wrongEntry.error || '') && !isPlcBusyError(wrongEntry.error),
        `the error is a PLC error the endpoint verifies by resolving again (error number ${plcErrorNumber(wrongEntry.error)})`
    );
    await ep.close();

    console.log('6) parallel reads on an empty cache');
    ep = await openEndpoint();
    const half = Math.max(1, Math.floor(symbols.length / 2));
    const t0 = process.hrtime.bigint();
    const parallel = await Promise.all([
        ep.node.resolveAndRead(symbols.slice(0, half)),
        ep.node.resolveAndRead(symbols.slice(-half)),
        ep.node.resolveAndRead(symbols),
        ep.node.resolveAndRead([symbols[0], missing])
    ]);
    console.log(`   ${fmt(Number(process.hrtime.bigint() - t0) / 1e6)} for 4 parallel reads`);
    check(ep.stats.explores === 1, `one shared explore (${ep.stats.explores})`);
    check(okCount(parallel[2], symbols) === symbols.length, 'all symbols read');
    await ep.close();

    console.log('7) stale cache entries self-heal');
    ep = await openEndpoint();
    ep.stats.corruptNextExplore = true; // first explore seeds wrong SymbolCRCs
    const healed = await ep.read(symbols);
    console.log(`   ${fmt(healed.ms)}`);
    check(healed.explores === 2, `explore + one re-explore (${healed.explores})`);
    check(okCount(healed.result, symbols) === symbols.length, 'all symbols read after the retry');
    check(ep.node._warnings.length === 1, `one "Stale address" warning (${ep.node._warnings.length})`);
    const next = await ep.read(symbols);
    check(next.explores === 0, `next read needs no explore (${next.explores})`);
    await ep.close();

    console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`}\n`);
    process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
    console.error('\nFAILED:', e && e.stack ? e.stack : e);
    process.exit(1);
});
