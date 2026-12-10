import { readFile } from 'node:fs/promises';
import test from 'node:test';
import assert from 'node:assert/strict';

async function loadController(path, bindings) {
    let source = await readFile(new URL(path, import.meta.url), 'utf8');
    source = source.replace(/^import .*?;\s*$/gms, '');
    source = source.replace('export default class extends Controller {', 'class ControllerUnderTest extends Controller {');
    source += '\nexport { ControllerUnderTest };';
    const setup = `
        class Controller {}
        const loadSwal = () => {};
        const swalConfirm = () => {};
        const swalToast = () => {};
        const swalDarkClass = () => '';
        const ensureCss = async () => {};
        const escapeHtml = value => String(value);
        const formatFileSize = () => '';
        const isDarkTheme = () => false;
    `;
    const moduleUrl = `data:text/javascript;base64,${Buffer.from(setup + source).toString('base64')}`;
    return (await import(moduleUrl)).ControllerUnderTest;
}

test('standalone Synchroniser click posts to the explicit sync-files URL and refreshes the list', async () => {
    const template = await readFile(new URL('../../templates/manager/_toolbar.html.twig', import.meta.url), 'utf8');
    assert.match(template, /data-action="neox-media-library#syncFiles"/);

    const Controller = await loadController('../../assets/controllers/neox_media_library_controller.js');
    const controller = Object.create(Controller.prototype);
    controller.syncFilesUrlValue = '/custom/manager/sync-files';
    let refreshes = 0;
    controller.load = () => { refreshes++; };
    const requests = [];
    globalThis.fetch = async (...args) => { requests.push(args); return { ok: true, json: async () => ({ imported: 1, deleted: 2, skipped: 3 }) }; };

    await controller.syncFiles();

    assert.equal(requests[0][0], '/custom/manager/sync-files');
    assert.equal(requests[0][1].method, 'POST');
    assert.equal(refreshes, 1);
});

test('reusable picker HLS button click posts to its explicit Symfony URL and reloads the grid', async () => {
    const template = await readFile(new URL('../../templates/form/media_picker_widget.html.twig', import.meta.url), 'utf8');
    assert.match(template, /data-neox-media-picker-sync-hls-url-value="\{\{ path\('neox_media_sync_hls'\) \}\}"/);

    const Controller = await loadController('../../assets/controllers/neox_media_picker_controller.js');
    const controller = Object.create(Controller.prototype);
    controller.syncHlsUrlValue = '/custom/media/sync-hls';

    const handler = {};
    const button = {
        disabled: false,
        title: '',
        attributes: {},
        classList: { add() {}, remove() {} },
        setAttribute(name, value) { this.attributes[name] = value; },
        removeAttribute(name) { delete this.attributes[name]; },
        addEventListener(name, callback) { handler[name] = callback; },
    };
    const tools = { appendChild(value) { this.button = value; } };
    globalThis.document = {
        createElement() { return { className: '', attributes: {}, classList: { add() {}, remove() {} }, setAttribute(name, value) { this.attributes[name] = value; }, removeAttribute(name) { delete this.attributes[name]; }, addEventListener(name, callback) { handler[name] = callback; } }; },
    };
    const body = {
        querySelector(selector) {
            if (selector === '.neox-media-picker-tools') return tools;
            if (selector.includes('search')) return { value: 'clip' };
            if (selector.startsWith('select')) return { value: 'video' };
            return null;
        },
    };
    const overlay = { hidden: true };
    let gridReloads = 0;
    controller._loadPickerGrid = (...args) => {
        gridReloads++;
        assert.deepEqual(args, [{}, overlay, 'clip', 'video']);
    };
    const requests = [];
    globalThis.fetch = async (...args) => { requests.push(args); return { ok: true }; };

    controller._addHlsSyncButton(body, {}, overlay);
    assert.ok(tools.button);
    await handler.click();

    assert.equal(requests[0][0], '/custom/media/sync-hls');
    assert.equal(requests[0][1].method, 'POST');
    assert.equal(gridReloads, 1);
    assert.equal(overlay.hidden, false);
});
