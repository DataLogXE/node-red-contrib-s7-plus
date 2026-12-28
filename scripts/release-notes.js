'use strict';

/*
 * Checks that a release tag, package.json and CHANGELOG.md belong together and prints the
 * changelog section of the version (text of the GitHub release).
 *
 *   node scripts/release-notes.js V0.4.0
 *
 * The tag is V<version> with a capital V: the compare links of the changelog use these names.
 */

const fs = require('node:fs');
const path = require('node:path');

function releaseNotes(tag, version, changelog) {
    if (tag !== `V${version}`) {
        throw new Error(`Tag ${tag} does not match version ${version} in package.json (expected V${version}).`);
    }
    const lines = changelog.split(/\r?\n/);
    const start = lines.findIndex((l) => l.startsWith(`## [${version}]`));
    if (start === -1) throw new Error(`CHANGELOG.md has no section [${version}].`);
    if (!/^## \[[^\]]+\] - \d{4}-\d{2}-\d{2}$/.test(lines[start].trim())) {
        throw new Error(`CHANGELOG.md: section [${version}] has no release date.`);
    }
    let end = lines.findIndex((l, i) => i > start && (/^## \[/.test(l) || /^\[[^\]]+\]: /.test(l)));
    if (end === -1) end = lines.length;
    const notes = lines.slice(start + 1, end).join('\n').trim();
    if (!notes) throw new Error(`CHANGELOG.md: section [${version}] is empty.`);
    if (!lines.some((l) => l.startsWith(`[${version}]: `) && l.endsWith(tag))) {
        throw new Error(`CHANGELOG.md: link [${version}] is missing or does not end with ${tag}.`);
    }
    return notes;
}

module.exports = { releaseNotes };

if (require.main === module) {
    const root = path.join(__dirname, '..');
    try {
        const { version } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
        const changelog = fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8');
        process.stdout.write(releaseNotes(process.argv[2] || '', version, changelog) + '\n');
    } catch (e) {
        console.error(e.message);
        process.exitCode = 1;
    }
}
