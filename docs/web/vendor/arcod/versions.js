// Language-version migration engine. The language has one public version today
// (0.1.0); this module is the seam where future version bumps get their rewrite
// rules, so `arcod upgrade` stays a single, tested path.
import { parse } from './parser.js?v=ca46d7ce';
export const LANG_VERSION = '0.1.0';
// Ordered list of supported language versions (oldest first).
export const VERSIONS = ['0.1.0'];
// Each entry rewrites a spec at `from` into `to`. Applied in sequence when a
// spec must travel more than one version. Empty today: 0.1.0 is the only
// version, so there is nothing to rewrite.
export const MIGRATIONS = {};
export function supportedVersions() {
    return [...VERSIONS];
}
export class VersionError extends Error {
}
export function compareVersions(a, b) {
    const pa = a.split('.').map((n) => Number(n) || 0);
    const pb = b.split('.').map((n) => Number(n) || 0);
    const len = Math.max(pa.length, pb.length);
    for (let i = 0; i < len; i++) {
        const x = pa[i] ?? 0;
        const y = pb[i] ?? 0;
        if (x !== y)
            return x < y ? -1 : 1;
    }
    return 0;
}
export function declaredVersion(source, file = 'main.arc') {
    return parse(source, file).version;
}
export function isKnownVersion(v) {
    return VERSIONS.includes(v);
}
export function migrateSpec(source, from, to, file = 'main.arc') {
    if (!isKnownVersion(from)) {
        throw new VersionError('unknown language version ' + from + ' (supported: ' + VERSIONS.join(', ') + ')');
    }
    if (!isKnownVersion(to)) {
        throw new VersionError('unknown target version ' + to + ' (supported: ' + VERSIONS.join(', ') + ')');
    }
    let fromIdx = VERSIONS.indexOf(from);
    const toIdx = VERSIONS.indexOf(to);
    if (toIdx < fromIdx) {
        throw new VersionError('downgrade ' + from + ' -> ' + to + ' is not supported');
    }
    let out = source;
    while (fromIdx < toIdx) {
        const step = VERSIONS[fromIdx] + '->' + VERSIONS[fromIdx + 1];
        const migrate = MIGRATIONS[step];
        if (!migrate) {
            throw new VersionError('no migration from ' + VERSIONS[fromIdx] + ' to ' + VERSIONS[fromIdx + 1] + ' (language moved faster than the tool)');
        }
        out = migrate(out);
        fromIdx++;
    }
    return out;
}
// Keep VERSIONS ordered by semver so that the migration chain stays correct as
// versions accumulate.
export function assertVersionOrder() {
    for (let i = 1; i < VERSIONS.length; i++) {
        if (compareVersions(VERSIONS[i - 1], VERSIONS[i]) >= 0) {
            throw new VersionError('VERSIONS is not ascending: ' + VERSIONS.join(', '));
        }
    }
}
