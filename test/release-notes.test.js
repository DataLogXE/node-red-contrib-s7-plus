'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { releaseNotes } = require('../scripts/release-notes');

const LOG = [
    '# Changelog', '', '## [Unreleased]', '', '## [1.2.0] - 2026-12-28', '', '### Fixed', '', '- b', '',
    '## [1.1.0] - 2026-01-01', '', '- a', '',
    '[1.2.0]: https://example.com/compare/V1.1.0...V1.2.0', '[1.1.0]: https://example.com/tag/V1.1.0'
].join('\r\n');

test('release notes are the changelog section of the version', () => {
    assert.strictEqual(releaseNotes('V1.2.0', '1.2.0', LOG), '### Fixed\n\n- b');
    assert.strictEqual(releaseNotes('V1.1.0', '1.1.0', LOG), '- a');
});

test('a release that does not fit together is refused', () => {
    assert.throws(() => releaseNotes('v1.2.0', '1.2.0', LOG), /expected V1\.2\.0/);
    assert.throws(() => releaseNotes('V1.2.0', '1.1.0', LOG), /does not match/);
    assert.throws(() => releaseNotes('V1.3.0', '1.3.0', LOG), /no section/);
    assert.throws(() => releaseNotes('V1.2.0', '1.2.0', LOG.replace(' - 2026-12-28', '')), /no release date/);
    assert.throws(() => releaseNotes('V1.2.0', '1.2.0', LOG.replace('- b', '').replace('### Fixed', '')), /is empty/);
    assert.throws(() => releaseNotes('V1.2.0', '1.2.0', LOG.replace('...V1.2.0', '...v1.2.0')), /link/);
});
