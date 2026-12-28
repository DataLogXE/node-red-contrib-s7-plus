'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const BufferStream = require('../lib/s7plus/buffer-stream');
const { GetVarSubstreamedResponse } = require('../lib/s7plus/pdu-messages');

// Response header: protocol V2, opcode response, function GetVarSubStreamed
// (0x0586), seq 0x0010, transport flags 0x34, return value 0 (VLQ).
const HEADER = '02320000058600000010340' + '0';

describe('GetVarSubstreamedResponse', () => {
    it('skips the unknown byte before the value (EffectiveProtectionLevel = 4)', () => {
        // unknown byte 0x00, PValue flags 0x00 + UDInt (0x04) value 4, integrity id 7
        const pdu = new BufferStream(Buffer.from(HEADER + '00' + '000404' + '07', 'hex'));
        const res = GetVarSubstreamedResponse.deserializeFromPdu(pdu);
        assert.equal(Number(res.returnValue), 0);
        assert.equal(res.value.toJs(), 4);
        assert.equal(res.integrityId, 7);
    });

    it('reads access level 2 (read access) the same way', () => {
        const pdu = new BufferStream(Buffer.from(HEADER + '00' + '000402' + '01', 'hex'));
        const res = GetVarSubstreamedResponse.deserializeFromPdu(pdu);
        assert.equal(res.value.toJs(), 2);
    });
});

const { S7CommPlusClient } = require('../lib/s7plus/client');

function clientWithLevel(level) {
    const c = new S7CommPlusClient();
    c._parsedPaom = { deviceCode: '6ES7 214-1AG40-0XB0' };
    c._readEffectiveProtectionLevel = async () => level;
    c._legitimateLegacy = async () => { throw new Error('legacy login must not be called'); };
    return c;
}

describe('_legitimate (protection level at connect)', () => {
    for (const level of [1, 2, 3]) {
        it(`level ${level} without password connects`, async () => {
            await clientWithLevel(level)._legitimate('', '');
        });
    }

    it('level 4 (no access) without password fails with "CPU: No access"', async () => {
        await assert.rejects(clientWithLevel(4)._legitimate('', ''), /CPU: No access/);
    });
});
