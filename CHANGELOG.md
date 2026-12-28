# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.4.0] - 2026-12-28

### Added

- S7-1200 support (firmware ≥ V4.5, TIA Portal ≥ V17, secure PG/HMI communication):
  - TLS handshake offers P-256 (and P-384) in addition to X25519. Every TLS 1.3 server has to support P-256; a CPU without X25519 now completes the handshake via HelloRetryRequest instead of failing. The ClientHello still carries one key share and fits one COTP TPDU (S7-1500 behaviour unchanged).
  - The COTP TPDU size from the PLC's connection confirm is used for splitting S7CommPlus requests. Previously 1024 bytes were assumed; a PLC that confirms a smaller TPDU now gets correctly sized fragments.
  - PLC test blocks `plc/s7-1200/` without the datatypes the S7-1200 does not have (`LInt`, `ULInt`, `LWord`, `LTime`, `LTOD`, `LDT`, `Date_And_Time`, `S5Time`).
  - README section *Supported PLCs* with minimum firmware per family.
- **S7+ Info**: `msg.payload.connection.tpduSize` (negotiated COTP TPDU size).
- `live-datatype-rw.js` prints PLC family, firmware, request limits and TPDU size after connecting.
- `test/scripts/live-resolve-timing.js`: times the symbol resolution of the endpoint against a live PLC and checks the cache behaviour (missing symbol, parallel reads, no periodic re-explore, SymbolCRC check of the PLC, self-heal).
- `test/scripts/live-program-change.js`: reads symbols cyclically and logs every status change, explore, warning and slow cycle with a timestamp, to watch the endpoint during a TIA download.

### Fixed

- A connect attempt that failed after the TCP connection was open (no answer to `InitSsl`, TLS handshake timeout, no answer to `CreateObject` or to the session setup) did not close that connection. The next attempt opened a new one and the old socket stayed established until Node-RED was restarted. Under a slow or overloaded host each reconnect attempt added one: on a Raspberry Pi 46 such connections filled the connection resources of an S7-1200, which then refused every client. A failed connect now closes its socket, and the transport closes a socket it still holds before it opens a new one.
- An endpoint that was closed (redeploy, node removed) could still open a connection that nothing closed again: a read, write or subscribe that was running at that moment reconnected on its retry, and a connect that was in flight completed after the close. A closed endpoint now refuses to connect, a connect that completes after the close is disconnected at once, and a disconnect during the TCP connect closes the socket that is being opened.
- Creating a subscription failed with `Cannot read properties of null (reading 'addAttribute')` for about 3 % of all creates, in phases, although the PLC had created it. The response to `CreateObject` for a subscription carries no object; what follows the object ids is the integrity id of the response, and the decoder took a value whose first byte looks like an attribute, relation or list (e.g. 4520, VLQ `0xA3 0x28`) for a member of an object. The subscription then stayed on the PLC without an owner until the next reconnect. The response is now read without an object, and the object decoder leaves bytes alone that are a member without an object.
- A subscription that could not be created was retried after up to 5 minutes instead of after 10 s when it had been waiting for a symbol the PLC does not export before: the 10 s polling for that symbol advanced the failure backoff. Waiting for a symbol no longer counts as a failure.
- A subscribe node that was deleted kept its subscription: the endpoint went on receiving the values from the PLC until it was restarted itself, and the PLC kept the subscription object. The close handler of the node never saw the *removed* flag of Node-RED, which is passed only to a handler that declares two parameters. The same happened without deleting the node when its endpoint was changed in the editor (the subscription stayed in the previous endpoint) or when all its symbols were removed. A node instance that is closed no longer sends or shows events of the subscription the endpoint keeps over a deploy.
- While a PLC was not reachable, every read or write started a connect attempt of its own, without any waiting time. A PLC that answers but refuses the client (no access, out of connection resources) or the wrong host got a connection and a TLS handshake per read cycle. After a failed attempt only the reconnect timer starts the next one, with its backoff of 1 s doubling to 30 s; calls in between fail at once with the error of the last attempt. A connection that is lost while online is still re-established by the next call at once. Consequence: after a longer outage the values return with the next timer attempt, at most 30 s after the PLC is reachable again, as it always was for subscriptions.
- A subscription that could not be created was not retried while cyclic reads or writes kept the client busy at every watchdog tick (reads that take most of their cycle time). The retries now queue behind the running operation; only a single long operation such as a full browse is waited for.
- The PLC protection level was never read: the `GetVarSubstreamed` response decoder did not skip the byte between return value and value (C# reference: `GetVarSubstreamedResponse`), so the level always decoded as empty. Found on an S7-1200 set to *No access (complete protection)*.
- Reading or writing a symbolic name that does not exist on the PLC no longer explores its DB on every call (about 1 s per read on an S7-1200). The endpoint remembers for 60 s that the PLC did not export the symbol and answers with the same error from the cache. The symbol is probed again after 60 s, after a reconnect, after a detected PLC program change and by an *S7+ Explore* of its DB, so a symbol that is downloaded later is picked up without a redeploy.
- Reads, writes and subscribes that miss the symbol cache on the same DB at the same time share one explore instead of queueing one each.
- Reads and writes follow a PLC program change on every firmware. When the PLC answers a resolved symbol with an error, the endpoint no longer interprets the error code: it differs from firmware to firmware, and only two exact codes of the S7-1500 were handled, so on an S7-1200 (FW V4.7) nothing, and on an S7-1500 (FW V4.1) a deleted or retyped variable or a deleted DB, kept failing until the cached address expired. The endpoint now explores the DB of the symbol again and compares. A symbol that resolves differently (other address, SymbolCRC or datatype, or gone) was stale: the access is repeated with the fresh address within the same call and the subscriptions are checked. When nothing changed, the error has another cause and is returned as it is; the same DB and error are verified again after 10 s, doubling up to 5 min, so an error that is not about the address costs no explore per access. Only the "PLC busy" answer during a download (`0xaff48300xxxxff9c`) is not verified. The warning `Stale address on … symbol(s)` names the PLC code and its error number (low 16 bits; observed: `-17` wrong SymbolCRC, `-255` variable deleted or retyped, `-12` DB deleted). Verified with TIA downloads on S7-1200 FW V4.7 and S7-1500 FW V2.9 / V4.1 (variable added, inserted, renamed, retyped, deleted; DB deleted and created again; CPU STOP/RUN) while reading, writing and subscribing.
- Subscriptions follow a PLC program change. An established subscription kept the addresses it was created with: after a TIA download that retyped, deleted or moved a subscribed variable (or deleted and re-created its DB) the PLC answered the item with an error and sent no more values until the next reconnect or redeploy. The endpoint now checks a subscription when one of its items reports an error and when a read or write detects a changed PLC program: it explores the DBs of the subscription again and recreates it when a symbol resolves differently (new address or SymbolCRC, gone, new). A subscription whose symbols are unchanged is left untouched.
- A subscription created with a stale address (e.g. PLC loaded while the connection was down) could stay without values until the next reconnect. The PLC reports the stale items once, in the first notification; when that arrived together with the response to `CreateObject`, the endpoint passed it on but did not check the subscription. Seen for 4 of 14 creates on an S7-1500 FW V4.1.
- A write that is repeated because of a stale address carries only the tags that failed. Previously all tags of the message were written again, including those the PLC had already accepted, so a command bit the PLC program had reset in the meantime was set twice.
- A subscribed symbol that is downloaded later joins its subscription within about a minute. The retry for symbols the PLC does not export runs every 10 s through the missing-symbol cache instead of with a backoff of up to 5 min, without additional explores.
- Missing symbols of one DB are re-probed together. A read and a write (or several nodes) that asked for missing symbols of the same DB at different times each triggered their own explore per minute.
- Nodes that ask for different symbols of one DB right after each other (a subscription, a read and a write at start-up, after a reconnect or after a PLC program change) no longer explore the DB once each. An explore counts as current for 2 s: a symbol of that DB that is not in the cache within this time was not exported and is reported as missing without another explore.
- After a detected PLC program change missing symbols are re-probed every 10 s for one minute. An explore that ran while the PLC was still being loaded could come back without the symbols of a DB, which then stayed "missing" for 60 s.
- A subscription the PLC refuses to create with a return value that is not known is retried with freshly resolved addresses instead of the cached ones. The return value in `Subscription create failed (returnValue=0x…)` is printed with all 64 bits.

### Changed

- Protection level *No access (complete protection)* now fails at connect with `CPU: No access (PLC protection level "No access (complete protection)")` instead of a later `CPU: Access denied` while browsing. Read and HMI access keep working as before.
- A failed TLS start (`InitSsl` or TLS handshake) now reports the TLS error and the requirements (S7-1500 FW ≥ V2.9, S7-1200 FW ≥ V4.5, TIA Portal ≥ V17) instead of a bare `TLS/SSL: Error`.
- PLC firmware with a patch level in the PAOM string (e.g. `V4.6.1`) is parsed; previously `deviceFamily` / `firmware` stayed empty.
- Resolved symbols are no longer re-explored every 5 minutes. The PLC checks the SymbolCRC on every read and write; a changed PLC program is answered with an error and the DB is explored again. The periodic re-explore only repeated that check and blocked the connection for the duration of an explore. Still re-resolved after 5 minutes: symbols without a SymbolCRC.

## [0.3.1] - 2026-11-23

### Fixed

- Subscriptions are now really deleted on the PLC: the `DeleteObject` request was missing the `0x00` byte and object qualifier after the object id, so the PLC rejected it, kept sending notifications and kept the subscription slot until disconnect. Every resubscribe/unsubscribe at runtime leaked one PLC subscription (limit 250).
- `deleteSubscription` evaluates the PLC return value and throws on failure instead of silently reporting success.
- Writing to a `String[n]` / `WString[n]` with a declared length other than 254 no longer fails with `PLC: Write error (0x80098d00…ffc3)` ([#2](https://github.com/DataLogXE/node-red-contrib-s7-plus/issues/2)). The write now carries the declared length of the target, which is read from the PLC once per address and cached.
- Large requests no longer reset the PLC connection: fragments of a request above one COTP TPDU (e.g. writing a `WString[1000]`) could be merged into a single TLS record larger than 1024 bytes, which the PLC answers with a TCP reset. Each fragment is now sent as its own TLS record.
- *Pick from PLC* / scope dialog no longer fails with `Browse failed` when the Node-RED editor runs under a sub-path (`httpAdminRoot`, reverse proxy) ([#1](https://github.com/DataLogXE/node-red-contrib-s7-plus/issues/1)). The browse requests now use a URL relative to the editor page.
- Live test scripts: `live-browse.js` loads the current `pvalue-codec` module; `live-datatype-rw.js` expects `BigInt` for LWord and compares Date by local calendar day (matches README type contract).

### Changed

- A text that does not fit the target string is no longer silently altered. A text longer than the declared length, or a `String` text with characters outside ISO-8859-1 (e.g. `€`, `Σ`), is rejected with a per-tag error and not written; other tags of the same message are still written. Previously the text was truncated at 254 characters or the characters were corrupted.
- Browse errors in the editor are more specific: instead of a bare `Browse failed` the dialog shows the HTTP status and a hint (e.g. route not found → restart Node-RED after installing or updating; no permission; no response from Node-RED). Failed browse requests are also logged as a warning in the Node-RED log with the PLC address.
- Editor browse sessions (for endpoints that are not deployed yet) hold fewer PLC connections: one connection per PLC address is shared by all open dialogs, the connection is released when the dialog closes, and an unused session is closed after 2 minutes (previously 15 minutes, and only checked when the next session was opened).

### Added

- Unit tests for `DeleteObject` request layout and response decoding.
- Unit tests for `String[n]` / `WString[n]` encoding and the write path (`test/string-write.test.js`), live tests `test/scripts/live-string-write.js` and `test/scripts/live-string-nodered.js`.
- Unit tests for TLS send ordering (`test/transport-tls-send.test.js`).
- Unit tests for editor browse sessions (`test/browse-sessions.test.js`).
- Admin endpoint `POST s7complus/browse/close` to release an editor browse session.
- PLC test blocks `plc/s7-1500/DB_StringTest.db` (optimized) and `DB_StringTestStd.db` (standard access) with all String / WString lengths, arrays and a struct.

## [0.3.0] - 2026-07-17

### Added

- Scoped CRC cache seeding after explore/browse: unresolved symbols trigger a targeted `browseFull` per DB or memory area; all flat-browser results are written into the endpoint CRC cache for subsequent read/write/subscribe.
- Streaming S7CommPlus frame reassembler for TLS transport: handles coalesced and split wire frames, stream resync, and oversized-PDU protection.
- Cooperative event-loop yielding during large flat browse and symbolic batch resolve (prevents Node-RED UI/timer starvation on big symbol catalogs).
- Bounded output message queue on the subscribe node: batched `node.send` via `setImmediate`, with overflow drop of oldest messages.
- Unit tests for frame assembly, cooperative scheduling, decode guards, explore/CRC cache seeding, tag routing, subscribe output batching, and extended write-path chunking.

### Changed

- **Breaking:** Read and Write nodes reject hex-only access strings without `symbolCrc`. Use symbolic paths (Pick from PLC / Explore names) or pass `symbolCrc` from explore results.
- Subscribe node rejects hex strings in `msg.addSymbols` (hex in `msg.symbols` continues to be ignored).
- S7CommPlus client: sequence-number-based response dispatch; bounded user-operation queue (max 16 in flight); large reads split into lock batches of up to 500 tags with event-loop yield between batches.
- Node help text updated for hex access string / `symbolCrc` rules on Read, Write, and Subscribe.

### Fixed

- Large multi-tag writes are chunked per PLC `tagsPerWriteMax` in lock batches of up to 50 tags (one PDU per batch, with pacing between batches); fixes TCP RST when writing many symbols in one Node-RED message on some S7-1500 CPUs.
- TLS/stream receive no longer mis-assembles coalesced or split frames under load (fast subscription cycles, large explores), which previously produced corrupt PDUs and froze the Node-RED event loop.
- PValue decode guards reject truncated or corrupt length fields immediately instead of looping synchronously for millions of iterations.
- SetMultiVariables write errors are taken from per-item `errorValues` only; the global response `returnValue` is no longer treated as a write failure.
- Large multi-tag reads release the user lock between batches and yield to the event loop between PDU chunks, reducing sustained PDU bursts that some PLCs answer with TCP RST.
- Subscribe notifications are sent via a deferred output queue instead of synchronous `node.send` on every PLC push.

## [0.2.0] - 2026-07-07

### Added

- `s7-plus subscribe` node: native PLC data-change subscriptions — the PLC pushes value changes (no polling). Configurable cycle time (minimum 100 ms), optional periodic resend of unchanged values, object/array output format, and runtime symbol overrides via `msg.symbols` / `msg.addSymbols`.
- `s7-plus info` node: session and PLC diagnostics in `msg.payload` (device family, firmware, PAOM, system limits, protection level, connection state), with optional automatic messages on connection state changes.
- Subscription lifecycle handling in the endpoint: automatic re-establishment after reconnect, watchdog-driven retry and healing of failed or partially resolved subscriptions, buffering of notifications that arrive before the subscription is registered, and guards for PLC subscription count/width limits.
- Example flows: `explore-symbols-flow.json` (symbol catalog browse, scoped browse, Explore → Read pipeline) and `subscribe-values-flow.json` (static and dynamic subscriptions).
- PLC test signal generator `FB_TestSignalGenerator.scl` with `DB_TestSignals.db`: animated test values for the example flows.
- Unit tests for subscription encoding/decoding, notification buffering, serial queue, session info and info-node state changes.

### Changed

- Example flows renamed and retargeted to `DB_TestSignals`: `write-single-values-flow.json` → `read-write-single-values-flow.json`, `read-write-test-flow.json` → `verify-read-write-values-flow.json`.
- README reworked: nodes table including subscribe/info, updated quick start, examples section and PLC setup instructions.
- npm keywords extended (`s7-1200`, `s7-1500`, `symbolic-access`, `optimized-blocks`, `tia-portal`, `iiot`).

## [0.1.1] - 2026-06-24

### Changed

- README: add DataLogXE maintainer note and copyright attribution.

## [0.1.0] - 2026-06-22

### Added

- Initial release.
- `s7-plus endpoint` config node: shared S7CommPlus connection (ISO-on-TCP, port 102) with timeout, lazy symbol resolution and reconnect/watchdog handling.
- `s7-plus read` node: read one or more symbols per message; results in `msg.payload`, with runtime overrides via `msg.symbols` and merging via `msg.addSymbols`.
- `s7-plus write` node: write values from `msg.payload`, with runtime symbol override via `msg.symbols` and datatypes resolved automatically from the PLC.
- `s7-plus explore` node: full symbol catalog browse (flat symbol names in `msg.payload`, optional `msg.infos`, browse summary in `msg.meta`).
- Symbolic addressing with "Pick from PLC" browser (DBs, structs, arrays) and optional expert access string (hex) support.
- Data type mapping for Siemens S7 datatypes to JavaScript types (Bool, Byte/Word/DWord, LWord, Char/WChar, String/WString, integer and floating-point types, Time/S5Time/LTime, date and time-of-day types, hardware datatypes).
- Example flows in `examples/`: read multiple values, write single values and automated read/write verification.
- PLC test data block sources in `plc/s7-1500/` and generator scripts in `scripts/`.

[Unreleased]: https://github.com/DataLogXE/node-red-contrib-s7-plus/compare/V0.4.0...HEAD
[0.4.0]: https://github.com/DataLogXE/node-red-contrib-s7-plus/compare/V0.3.1...V0.4.0
[0.3.1]: https://github.com/DataLogXE/node-red-contrib-s7-plus/compare/V0.3.0...V0.3.1
[0.3.0]: https://github.com/DataLogXE/node-red-contrib-s7-plus/compare/V0.2.0...V0.3.0
[0.2.0]: https://github.com/DataLogXE/node-red-contrib-s7-plus/compare/V0.1.1...V0.2.0
[0.1.1]: https://github.com/DataLogXE/node-red-contrib-s7-plus/compare/v0.1.0...V0.1.1
[0.1.0]: https://github.com/DataLogXE/node-red-contrib-s7-plus/releases/tag/v0.1.0
