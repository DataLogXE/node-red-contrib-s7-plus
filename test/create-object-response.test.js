'use strict';

/**
 * The response to CreateObject for a subscription carries the object ids
 * and no object. What follows is the integrity id of the response, a VLQ
 * number (sequence number + integrity id of the request) whose first byte
 * can have any value, also one that looks like the start of an object
 * (0xA1) or of an attribute (0xA3). Found on an S7-1500 (FW V4.1): at
 * sequence number about 3000 and integrity id about 1450 the sum was 4520,
 * VLQ 0xA3 0x28, the decoder took it for an attribute without object and
 * the create failed with "Cannot read properties of null (reading
 * 'addAttribute')" although the PLC had created the subscription.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const S7p = require('../lib/s7plus/s7p');
const BufferStream = require('../lib/s7plus/buffer-stream');
const PObject = require('../lib/s7plus/pobject');
const { Opcode, Functioncode, ProtocolVersion, ElementID } = require('../lib/s7plus/constants');
const { CreateObjectResponse } = require('../lib/s7plus/pdu-messages');

const SUBSCRIPTION_OBJECT_ID = 0x70000c8a;

function createObjectResponse(integrityId) {
    const buf = new BufferStream();
    S7p.encodeByte(buf, ProtocolVersion.V2);
    S7p.encodeByte(buf, Opcode.Response);
    S7p.encodeUInt16(buf, 0);
    S7p.encodeUInt16(buf, Functioncode.CreateObject);
    S7p.encodeUInt16(buf, 0);
    S7p.encodeUInt16(buf, 3000);        // sequence number
    S7p.encodeByte(buf, 0x34);          // transport flags
    S7p.encodeByte(buf, 0x00);          // return value 0 (VLQ)
    S7p.encodeByte(buf, 1);             // object id count
    S7p.encodeUInt32Vlq(buf, SUBSCRIPTION_OBJECT_ID);
    S7p.encodeUInt32Vlq(buf, integrityId);
    return new BufferStream(Buffer.from(buf.toBuffer()));
}

// Integrity ids whose first VLQ byte is an element id of the object codec.
const LOOKALIKES = [
    [4520, ElementID.Attribute, 'the value seen on the PLC'],
    [0x21 << 7, ElementID.StartOfObject],
    [0x22 << 7, ElementID.TerminatingObject],
    [0x23 << 7, ElementID.Attribute],
    [0x24 << 7, ElementID.Relation],
    [0x2b << 7, ElementID.VartypeList],
    [0x2c << 7, ElementID.VarnameList],
    [(0x23 << 14) + 5, ElementID.Attribute, '3-byte VLQ'],
    [(0x21 << 21) + 77, ElementID.StartOfObject, '4-byte VLQ']
];

describe('CreateObject response of a subscription', () => {
    it('the test values really start with an element id', () => {
        for (const [integrityId, elementId] of LOOKALIKES) {
            const buf = new BufferStream();
            S7p.encodeUInt32Vlq(buf, integrityId);
            assert.equal(buf.toBuffer()[0], elementId, `integrity id ${integrityId}`);
        }
    });

    for (const [integrityId, elementId, note] of LOOKALIKES) {
        const hex = `0x${elementId.toString(16)}`;
        it(`returns the object id when the integrity id ${integrityId} starts with ${hex}${note ? ` (${note})` : ''}`, () => {
            const res = CreateObjectResponse.deserializeFromPdu(createObjectResponse(integrityId), false);
            assert.equal(res.returnValue, 0n);
            assert.deepEqual(res.objectIds, [SUBSCRIPTION_OBJECT_ID]);
            assert.equal(res.responseObject, null);
        });
    }

    it('ordinary integrity ids decode as before', () => {
        for (const integrityId of [0, 1, 127, 128, 3000, 70000, 0xffffffff]) {
            const res = CreateObjectResponse.deserializeFromPdu(createObjectResponse(integrityId), false);
            assert.deepEqual(res.objectIds, [SUBSCRIPTION_OBJECT_ID]);
        }
    });
});

describe('PObject.decode on bytes that are not an object', () => {
    for (const tag of [ElementID.Attribute, ElementID.Relation, ElementID.VartypeList, ElementID.VarnameList]) {
        it(`a member (0x${tag.toString(16)}) without an object is left alone`, () => {
            const buf = new BufferStream(Buffer.from([tag, 0x28, 0x00, 0x00, 0x00, 0x00]));
            const obj = PObject.decode(buf);
            assert.ok(obj instanceof PObject);
            assert.equal(buf.position, 0, 'nothing consumed');
        });
    }

    it('an object with attributes still decodes', () => {
        const buf = new BufferStream();
        S7p.encodeByte(buf, ElementID.StartOfObject);
        S7p.encodeUInt32(buf, 0x11223344);
        S7p.encodeUInt32Vlq(buf, 287);
        S7p.encodeUInt32Vlq(buf, 0);
        S7p.encodeUInt32Vlq(buf, 0);
        S7p.encodeByte(buf, ElementID.TerminatingObject);
        const obj = PObject.decode(new BufferStream(Buffer.from(buf.toBuffer())));
        assert.equal(obj.relationId, 0x11223344);
        assert.equal(obj.classId, 287);
    });
});
