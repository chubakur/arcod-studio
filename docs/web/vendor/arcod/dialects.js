// SQL dialects. The compiler owns the shape of the data model; the dialect
// owns how that shape is spelled in a particular database. Keeping the two
// apart is what lets the same spec produce MySQL DDL today and Postgres DDL
// without forking migration.ts.
//
// v0.1 ships MySQL as the runtime dialect (the bundled wire client speaks its
// protocol) and Postgres as a DDL target: the plan is generated and testable,
// the runtime adapter is the next step (B5.2).
import { utcDateTime } from './instant.js?v=2b0fd589';
const MYSQL_TYPES = {
    int: 'BIGINT',
    float: 'DOUBLE',
    number: 'DOUBLE',
    decimal: 'DECIMAL(30,6)',
    bool: 'TINYINT(1)',
    boolean: 'TINYINT(1)',
    uuid: 'CHAR(36)',
    datetime: 'DATETIME(3)',
    bytes: 'LONGBLOB',
    enum: 'VARCHAR(64)',
};
const POSTGRES_TYPES = {
    int: 'BIGINT',
    float: 'DOUBLE PRECISION',
    number: 'DOUBLE PRECISION',
    decimal: 'NUMERIC(30,6)',
    bool: 'BOOLEAN',
    boolean: 'BOOLEAN',
    uuid: 'UUID',
    datetime: 'TIMESTAMPTZ',
    bytes: 'BYTEA',
    enum: 'VARCHAR(64)',
};
// The width of a bounded string column, or null when the column stays TEXT.
// An indexed string is a key, so the dialect's index width caps it — but a
// tighter bound written in the spec still wins, because narrower is always
// safe. A bound too wide for VARCHAR also falls back to TEXT: the runtime
// keeps enforcing the number the contract promises.
function stringWidth(unique, max, cap) {
    if (typeof max !== 'number' || !(max > 0))
        return unique ? 191 : null;
    const width = unique ? Math.min(max, 191) : max;
    if (width <= cap)
        return width;
    return unique ? 191 : null;
}
function quoteWith(open, close) {
    return (name) => open + String(name).split(close).join(close + close) + close;
}
function stringDefault(value) {
    return "'" + value.replace(/'/g, "''") + "'";
}
export const MYSQL = {
    name: 'mysql',
    quote: quoteWith('`', '`'),
    type(base, unique, max) {
        if (base === 'string' || base === 'email' || base === 'url' || base === 'uri') {
            // 16383 is the largest VARCHAR utf8mb4 allows.
            const width = stringWidth(unique, max, 16383);
            return width === null ? 'TEXT' : 'VARCHAR(' + width + ')';
        }
        // hasOwn first: a field whose type is an undeclared name like `toString`
        // would otherwise answer a function, and that source text would become the
        // column type in the DDL.
        return Object.hasOwn(MYSQL_TYPES, base) ? MYSQL_TYPES[base] : 'JSON';
    },
    defaultLiteral(value, base) {
        if (value === null)
            return 'NULL';
        if (typeof value === 'boolean')
            return value ? '1' : '0';
        if (typeof value === 'number')
            return String(value);
        // MySQL's DATETIME literal has no zone: `DEFAULT '2026-01-01T00:00:00Z'`
        // is error 1067 at migration time. Write the same instant in UTC.
        if (base === 'datetime') {
            const utc = utcDateTime(value);
            if (utc)
                return stringDefault(utc);
        }
        return stringDefault(value);
    },
    tableSuffix: ' ENGINE=InnoDB',
    migrationsTable: 'CREATE TABLE IF NOT EXISTS arcod_migrations (version VARCHAR(16) NOT NULL PRIMARY KEY, checksum VARCHAR(64) NOT NULL, applied_at BIGINT NOT NULL) ENGINE=InnoDB',
    primaryKey: (field) => 'PRIMARY KEY (' + MYSQL.quote(field) + ')',
    uniqueKey: (table, fields) => 'UNIQUE KEY ' + MYSQL.quote('uq_' + table + '_' + fields.join('_')) + ' (' + fields.map((field) => MYSQL.quote(field)).join(', ') + ')',
    indexStatement: (table, field) => 'KEY ' + MYSQL.quote('idx_' + table + '_' + field) + ' (' + MYSQL.quote(field) + ')',
};
export const POSTGRES = {
    name: 'postgres',
    quote: quoteWith('"', '"'),
    type(base, unique, max) {
        if (base === 'string' || base === 'email' || base === 'url' || base === 'uri') {
            // Postgres caps a VARCHAR at 10 MB of characters.
            const width = stringWidth(unique, max, 10485760);
            return width === null ? 'TEXT' : 'VARCHAR(' + width + ')';
        }
        return Object.hasOwn(POSTGRES_TYPES, base) ? POSTGRES_TYPES[base] : 'JSONB';
    },
    defaultLiteral(value, base) {
        if (value === null)
            return 'NULL';
        if (typeof value === 'boolean')
            return value ? 'TRUE' : 'FALSE';
        if (typeof value === 'number')
            return String(value);
        // TIMESTAMPTZ accepts the ISO instant as written, zone included.
        if (base === 'datetime')
            return stringDefault(value) + '::timestamptz';
        return stringDefault(value);
    },
    tableSuffix: '',
    migrationsTable: 'CREATE TABLE IF NOT EXISTS arcod_migrations (version VARCHAR(16) PRIMARY KEY, checksum VARCHAR(64) NOT NULL, applied_at BIGINT NOT NULL)',
    primaryKey: (field) => 'PRIMARY KEY (' + POSTGRES.quote(field) + ')',
    uniqueKey: (table, fields) => 'CONSTRAINT ' + POSTGRES.quote('uq_' + table + '_' + fields.join('_')) + ' UNIQUE (' + fields.map((field) => POSTGRES.quote(field)).join(', ') + ')',
    // Postgres indexes are their own statements; CREATE TABLE has no KEY clause.
    indexStatement: (table, field) => 'CREATE INDEX IF NOT EXISTS ' + POSTGRES.quote('idx_' + table + '_' + field) + ' ON ' + POSTGRES.quote(table) + ' (' + POSTGRES.quote(field) + ')',
};
export const DIALECTS = { mysql: MYSQL, postgres: POSTGRES };
export function dialectNamed(name) {
    if (!name || name === 'mysql')
        return MYSQL;
    if (name === 'postgres' || name === 'postgresql')
        return POSTGRES;
    throw new Error('unknown sql dialect ' + name + ' (mysql, postgres)');
}
