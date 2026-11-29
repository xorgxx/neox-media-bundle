import { readFile } from 'node:fs/promises';
import test from 'node:test';
import assert from 'node:assert/strict';

const source = await readFile(new URL('../../assets/helpers/utils.js', import.meta.url), 'utf8');
const { formatFileSize } = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);

test('formats byte sizes with IEC units', () => {
    assert.equal(formatFileSize(0), '0 o');
    assert.equal(formatFileSize(1024 ** 2), '1.0 Mio');
    assert.equal(formatFileSize(5 * 1024 ** 3), '5.0 Gio');
});

test('returns empty text for missing or invalid sizes', () => {
    assert.equal(formatFileSize(null), '');
    assert.equal(formatFileSize(Number.NaN), '');
    assert.equal(formatFileSize(-1), '');
});
