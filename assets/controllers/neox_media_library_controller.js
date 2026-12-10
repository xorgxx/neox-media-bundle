import { Controller } from '@hotwired/stimulus';
import { loadSwal, swalConfirm, swalToast, swalDarkClass } from '../helpers/swal.js';
import { escapeHtml, formatFileSize } from '../helpers/utils.js';

export default class extends Controller {
    static targets = [
        'grid', 'empty', 'search', 'inspector', 'preview',
        'title', 'alt', 'description', 'meta', 'downloadBtn', 'loadMore', 'sortSelect', 'statusBar',
        'overlay', 'saveBtn', 'removeBtn', 'collections', 'directories', 'bulkActions', 'themeBtn'
    ];

    static values = {
        apiUrl: String,
        directoriesUrl: String,
        directoryCreateUrl: String,
        syncFilesUrl: String,
        syncHlsUrl: String,
        updateUrl: String,
        deleteUrl: String,
        bulkDeleteUrl: String,
        collectionCreateUrl: String,
        collectionBulkAddUrl: String,
        collectionRemoveUrl: String,
        collectionBulkRemoveUrl: String,
        uploadUrl: String,
        embedUrl: String,
        csrf: String,
        picker: { type: Boolean, default: false }
    };

    connect() {
        this.type = '';
        this.sort = 'updatedAt';
        this.offset = 0;
        this.limit = 60;
        this.total = 0;
        this.items = [];
        this.selected = null;
        this.selectedIds = new Set();
        this.hlsPlayer = null;
        this.multiSelectMode = false;
        this.collectionId = null;
        this.storageDir = 'home';
        this.sandboxed = false;
        this.initTheme();
        this.load();
        this.loadDirectories();

        this.element.addEventListener('neox-media-upload:uploaded', () => this.load());
        this.element.addEventListener('neox-media-upload:failed', (e) => this.showUploadError(e));

        if (this.hasCollectionsTarget) {
            this.collectionsTarget.addEventListener('dragover', (e) => {
                e.preventDefault();
                if (e.dataTransfer) {
                    e.dataTransfer.dropEffect = 'copy';
                    try { e.dataTransfer.setData('text', ''); } catch {}
                }
                const btn = e.target.closest('[data-collection-id]');
                this.collectionsTarget.querySelectorAll('.drag-over').forEach(el => el.classList.remove('drag-over'));
                if (btn) btn.classList.add('drag-over');
            });

            this.collectionsTarget.addEventListener('dragleave', (e) => {
                if (!e.currentTarget.contains(e.relatedTarget)) {
                    this.collectionsTarget.querySelectorAll('.drag-over').forEach(el => el.classList.remove('drag-over'));
                }
            });

            this.collectionsTarget.addEventListener('drop', (e) => {
                e.preventDefault();
                this.collectionsTarget.querySelectorAll('.drag-over').forEach(el => el.classList.remove('drag-over'));

                const btn = e.target.closest('[data-collection-id]');
                const collectionId = btn?.dataset.collectionId;
                const files = [...(e.dataTransfer?.files || [])];
                if (!files.length || !collectionId) return;

                this.uploadToCollection(files, collectionId);
            });
        }
    }

    disconnect() {
        this.destroyHlsPlayer();
    }

    goBack(event) {
        const returnUrl = event.currentTarget.dataset.returnUrl;
        if (returnUrl) {
            window.location.href = returnUrl;
            return;
        }

        window.history.back();
    }
    async addLink() {
        const Swal = await loadSwal();

        const result = await Swal.fire({
            title: 'Ajouter un lien',
            input: 'url',
            inputPlaceholder: 'https://www.youtube.com/watch?v=...',
            inputAttributes: { autocapitalize: 'off' },
            showCancelButton: true,
            cancelButtonText: 'Annuler',
            confirmButtonText: 'Ajouter',
            reverseButtons: true,
            customClass: { container: swalDarkClass() },
            showLoaderOnConfirm: true,
            preConfirm: async (url) => {
                if (!url || !url.trim()) {
                    Swal.showValidationMessage('URL requise');
                    return false;
                }
                try {
                    const response = await fetch(this.embedUrlValue, {
                        method: 'POST',
                        body: JSON.stringify({ url: url.trim() }),
                        headers: {
                            'Content-Type': 'application/json',
                            'X-Requested-With': 'XMLHttpRequest',
                            'X-CSRF-Token': this.csrfValue,
                        },
                    });
                    if (!response.ok) {
                        const err = await response.json().catch(() => ({}));
                        throw new Error(err.error || response.status);
                    }
                    return await response.json();
                } catch (err) {
                    Swal.showValidationMessage(`Erreur: ${err.message}`);
                }
            },
        });

        if (result.isConfirmed && result.value) {
            swalToast('success', 'Lien ajouté');
            this.offset = 0;
            this.items = [];
            this.load();
        }
    }

    async uploadToCollection(files, collectionId) {
        this.setGridLoading(true);
        swalToast('info', 'Upload vers collection...', 2000);

        try {
            const body = new FormData();
            files.forEach(file => body.append('files[]', file));
            body.append('storage_dir', this.storageDir === '__root__' ? 'home' : (this.storageDir || 'home'));

            const uploadResponse = await fetch(this.uploadUrlValue, {
                method: 'POST',
                body,
                headers: {
                    'X-Requested-With': 'XMLHttpRequest',
                    'X-CSRF-Token': this.csrfValue
                }
            });

            if (!uploadResponse.ok) {
                const err = await uploadResponse.json().catch(() => ({}));
                swalToast('error', `Erreur upload: ${err.error || uploadResponse.status}`);
                return;
            }

            const result = await uploadResponse.json();
            const ids = (result.items || []).map(i => i.id);
            if (!ids.length) return;

            const url = this.collectionBulkAddUrlValue.replace('/collections/0/', `/collections/${collectionId}/`);
            const addResponse = await fetch(url, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'X-Requested-With': 'XMLHttpRequest',
                    'X-CSRF-Token': this.csrfValue
                },
                body: JSON.stringify({ ids })
            });

            if (addResponse.ok) {
                const addResult = await addResponse.json();
                swalToast('success', `${addResult.added} fichier(s) ajouté(s) à la collection`);
                this.load();
            }
        } catch (err) {
            console.error('neox-media-library: uploadToCollection failed', err);
        } finally {
            this.setGridLoading(false);
        }
    }

    async load(append = false) {
        if (!append) this.offset = 0;

        const params = new URLSearchParams();
        if (this.searchTarget?.value) params.set('q', this.searchTarget.value);
        if (this.type) params.set('type', this.type);
        if (this.sort) params.set('sort', this.sort);
        if (this.collectionId) params.set('collection', this.collectionId);
        if (this.storageDir) params.set('storage_dir', this.storageDir);
        if (this.sandboxed) params.set('sandboxed', '1');
        params.set('limit', this.limit);
        params.set('offset', this.offset);

        this.setGridLoading(true);
        try {
            const response = await fetch(`${this.apiUrlValue}?${params}`, {
                headers: { 'X-Requested-With': 'XMLHttpRequest' }
            });
            if (!response.ok) {
                console.error('neox-media-library: API error', response.status);
                return;
            }
            const data = await response.json();
            this.total = data.total ?? data.items?.length ?? 0;

            if (append) {
                this.items = [...this.items, ...(data.items || [])];
            } else {
                this.items = data.items || [];
            }
            this.render(this.items);
        } catch (err) {
            console.error('neox-media-library: load failed', err);
        } finally {
            this.setGridLoading(false);
        }
    }

    async loadDirectories() {
        if (!this.hasDirectoriesTarget || !this.hasDirectoriesUrlValue) return;
        const response = await fetch(this.directoriesUrlValue, { headers: { 'X-Requested-With': 'XMLHttpRequest' } });
        if (!response.ok) return;
        const data = await response.json();
        const tree = this.directoriesTarget.querySelector('ul') || this.directoriesTarget;
        tree.innerHTML = '';
        const nodes = new Map();
        const add = (path, parent) => {
            const li = document.createElement('li');
            li.setAttribute('role', 'treeitem');
            li.dataset.directoryPath = path;
            const row = document.createElement('div');
            row.className = 'neox-media-directory-row';
            const spacer = document.createElement('span');
            spacer.className = 'neox-media-directory-spacer';
            spacer.setAttribute('aria-hidden', 'true');
            row.appendChild(spacer);
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'neox-media-directory-select';
            button.dataset.storageDir = path;
            button.dataset.action = 'neox-media-library#filterStorageDir';
            button.textContent = path === '__root__' ? 'Non classés' : path === 'home' ? 'Home' : path.split('/').at(-1);
            button.title = path;
            if (path === this.storageDir) button.classList.add('active');
            row.appendChild(button);
            li.appendChild(row);
            parent.appendChild(li);
            nodes.set(path, li);
            return li;
        };
        add('__root__', tree);
        const paths = new Set(['home']);
        for (const path of (data.directories || [])) {
            if (typeof path !== 'string' || !/^home(?:\/[a-zA-Z0-9_-]+)*$/.test(path)) continue;
            const parts = path.split('/');
            for (let i = 1; i <= parts.length; i++) paths.add(parts.slice(0, i).join('/'));
        }
        for (const path of [...paths].sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b))) {
            const parentPath = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : null;
            const parentNode = parentPath ? nodes.get(parentPath) : null;
            let parentList = tree;
            if (parentNode) {
                parentList = parentNode.querySelector(':scope > ul');
                if (!parentList) {
                    parentList = document.createElement('ul');
                    parentList.setAttribute('role', 'group');
                    parentList.className = 'neox-media-directory-children';
                    parentNode.appendChild(parentList);
                    const row = parentNode.querySelector(':scope > .neox-media-directory-row');
                    const spacer = row.querySelector('.neox-media-directory-spacer');
                    const toggle = document.createElement('button');
                    toggle.type = 'button';
                    toggle.className = 'neox-media-directory-toggle';
                    toggle.setAttribute('aria-label', `Déplier ${parentPath}`);
                    toggle.setAttribute('aria-expanded', 'false');
                    toggle.textContent = '▸';
                    toggle.addEventListener('click', () => this.setDirectoryExpanded(parentNode, !parentNode.classList.contains('is-open')));
                    row.replaceChild(toggle, spacer);
                }
            }
            add(path, parentList);
        }
        if (this.storageDir !== '__root__') {
            const selected = nodes.get(this.storageDir);
            const ancestors = [];
            for (let node = selected; node && node !== tree; node = node.parentElement?.closest('li[role="treeitem"]')) {
                if (node.querySelector(':scope > ul')) ancestors.unshift(node);
            }
            for (const node of ancestors) this.setDirectoryExpanded(node, true, false);
        }
    }

    setDirectoryExpanded(node, expanded, animate = true) {
        const children = node.querySelector(':scope > ul');
        if (!children || node.classList.contains('is-open') === expanded) return;
        if (expanded) {
            for (const sibling of node.parentElement.children) {
                if (sibling !== node && sibling.classList.contains('is-open')) this.setDirectoryExpanded(sibling, false);
            }
        }
        const fromHeight = children.getBoundingClientRect().height;
        children.getAnimations().forEach(animation => animation.cancel());
        node.classList.toggle('is-open', expanded);
        const toggle = node.querySelector(':scope > .neox-media-directory-row > .neox-media-directory-toggle');
        toggle.setAttribute('aria-expanded', String(expanded));
        toggle.setAttribute('aria-label', `${expanded ? 'Replier' : 'Déplier'} ${node.dataset.directoryPath}`);
        toggle.textContent = expanded ? '▾' : '▸';
        if (animate && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
            children.animate([
                { height: `${fromHeight}px`, opacity: expanded ? 0 : 1 },
                { height: `${expanded ? children.scrollHeight : 0}px`, opacity: expanded ? 1 : 0 },
            ], { duration: 220, easing: 'ease-in-out' });
        }
    }

    filterStorageDir(event) {
        this.storageDir = event.currentTarget.dataset.storageDir || 'home';
        const node = event.currentTarget.closest('li[role="treeitem"]');
        if (node?.querySelector(':scope > ul')) this.setDirectoryExpanded(node, true);
        this.offset = 0;
        this.load();
        const upload = this.element.querySelector('[data-controller~="neox-media-upload"]');
        if (upload) upload.dataset.neoxMediaUploadStorageDirValue = this.storageDir === '__root__' ? 'home' : this.storageDir;
        this.directoriesTarget?.querySelectorAll('.active').forEach(el => el.classList.remove('active'));
        event.currentTarget.classList.add('active');
    }

    async createDirectory() {
        const name = window.prompt('Nom du sous-dossier (ex. video) :');
        if (!name) return;
        const parent = this.storageDir === '__root__' || !this.storageDir ? 'home' : this.storageDir.split(',')[0];
        const response = await fetch(this.directoryCreateUrlValue, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
            body: JSON.stringify({ name: name.trim(), parent }),
        });
        if (!response.ok) return;
        await this.loadDirectories();
    }

    async syncFiles() {
        const response = await fetch(this.syncFilesUrlValue, { method: 'POST', headers: { 'X-Requested-With': 'XMLHttpRequest' } });
        if (!response.ok) {
            swalToast('error', 'Échec de la synchronisation des médias.');
            return;
        }
        const result = await response.json();
        swalToast('success', `Synchronisation terminée : ${result.imported ?? 0} importé(s), ${result.deleted ?? 0} supprimé(s), ${result.skipped ?? 0} ignoré(s).`);
        this.load();
    }

    async syncHls() {
        const response = await fetch(this.syncHlsUrlValue, { method: 'POST', headers: { 'X-Requested-With': 'XMLHttpRequest' } });
        if (response.ok) this.load();
    }

    render(items) {
        this.gridTarget.innerHTML = '';
        if (this.hasEmptyTarget) this.emptyTarget.hidden = items.length !== 0;

        for (const media of items) {
            const card = document.createElement('button');
            card.type = 'button';
            card.className = 'neox-media-card';
            card.dataset.id = media.id;
            card.addEventListener('click', () => this.select(media, card));

            const thumb = this.thumbnail(media);
            const title = escapeHtml(media.title || media.name || `#${media.id}`);
            const statusBadge = this.statusBadge(media.status);
            const sandboxBadge = media.sandboxed ? '<span class="neox-media-sandbox-card-badge">Sandbox</span>' : '';

            card.innerHTML = `
                <div class="neox-media-card-preview">${thumb}${statusBadge}${sandboxBadge}</div>
                <div class="neox-media-card-body">
                    <strong>${title}</strong>
                    <small>${escapeHtml(media.type)} · ${formatFileSize(media.size)}</small>
                </div>
            `;

            if (this.collectionId) {
                const removeBtn = document.createElement('span');
                removeBtn.className = 'neox-media-card-remove';
                removeBtn.title = 'Retirer de la collection';
                removeBtn.textContent = '×';
                removeBtn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    e.preventDefault();
                    this.removeFromCollection(media.id);
                });
                card.appendChild(removeBtn);
            }

            this.gridTarget.appendChild(card);
        }

        if (this.hasLoadMoreTarget) {
            this.loadMoreTarget.hidden = (this.offset + this.limit) >= this.total;
        }
    }

    statusBadge(status) {
        if (!status || status === 'ready') return '';
        const labels = { pending: '⏳', processing: '⚙️', failed: '❌' };
        const label = labels[status] ?? '';
        return label ? `<span class="neox-media-status-badge" data-status="${status}">${label}</span>` : '';
    }

    thumbnail(media, { full = false } = {}) {
        if (media.source === 'embed') {
            if (full && media.embedUrl) {
                return `<iframe src="${escapeHtml(media.embedUrl)}" frameborder="0" allowfullscreen style="width:100%;aspect-ratio:16/9;border-radius:var(--radius-md)"></iframe>`;
            }
            if (media.thumbUrl) return `<img src="${escapeHtml(media.thumbUrl)}" alt="" loading="lazy">`;
            return `<div class="neox-media-icon">🎬</div>`;
        }
        if (media.type === 'video' && this.isHlsMedia(media)) {
            if (!full) return `<img src="${escapeHtml(this.hlsPosterUrl())}" alt="Aperçu HLS" loading="lazy">`;
            const url = escapeHtml(media.url || '');
            return url
                ? `<video src="${url}" controls playsinline preload="metadata" aria-label="Lecture de la vidéo HLS"></video>`
                : '<div class="neox-media-hls-message" role="status">URL de lecture HLS indisponible.</div>';
        }
        if (media.thumbUrl && media.type !== 'image' && !full) {
            return `<img src="${escapeHtml(media.thumbUrl)}" alt="" loading="lazy">`;
        }
        const thumb = full ? (media.url || media.thumbUrl) : (media.thumbUrl || media.url);
        const url = escapeHtml(thumb || '');
        if (media.type === 'image' && url) return `<img src="${url}" alt="" loading="lazy">`;
        if (media.type === 'video' && url) return `<video src="${url}" muted preload="metadata"></video>`;
        if (media.type === 'audio') return `<div class="neox-media-icon">♫</div>`;
        return `<div class="neox-media-icon">📄</div>`;
    }

    isHlsMedia(media) {
        return /mpegurl|vnd\.apple\.mpegurl/i.test(media.mimeType || '')
            || /\.m3u8(?:$|[?#])/i.test(`${media.name || ''} ${media.url || ''}`);
    }

    hlsPosterUrl() {
        const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 360"><defs><linearGradient id="g" x2="1" y2="1"><stop stop-color="#25244a"/><stop offset="1" stop-color="#111827"/></linearGradient></defs><rect width="640" height="360" fill="url(#g)"/><circle cx="320" cy="165" r="54" fill="#818cf8" fill-opacity=".22"/><path d="m306 135 48 30-48 30z" fill="#c7d2fe"/><text x="320" y="270" fill="#c7d2fe" font-family="Arial,sans-serif" font-size="22" text-anchor="middle" letter-spacing="5">HLS VIDEO</text></svg>';
        return `data:image/svg+xml,${encodeURIComponent(svg)}`;
    }

    async mountHlsPlayer(media) {
        this.destroyHlsPlayer();
        if (media.type !== 'video' || !this.isHlsMedia(media) || !media.url) return;

        const video = this.previewTarget.querySelector('video');
        if (!video) return;

        // Safari and some other browsers can play HLS natively.
        if (video.canPlayType('application/vnd.apple.mpegurl')) {
            video.src = media.url;
            return;
        }

        try {
            // hls.js is an optional host-application importmap dependency.
            const module = await import('hls.js');
            if (this.selected?.id !== media.id || !video.isConnected) return;
            const Hls = module.default || module.Hls || module;
            if (!Hls.isSupported?.()) {
                this.showHlsMessage('Ce navigateur ne prend pas en charge la lecture HLS.');
                return;
            }

            const player = new Hls();
            this.hlsPlayer = player;
            player.loadSource(media.url);
            player.attachMedia(video);
            player.on(Hls.Events.ERROR, (_event, data) => {
                if (data?.fatal && this.hlsPlayer === player) {
                    this.showHlsMessage('La playlist HLS ou ses segments sont indisponibles. Vérifiez leur URL et les droits CORS.');
                    this.destroyHlsPlayer();
                }
            });
        } catch (error) {
            console.info('HLS playback needs the optional hls.js import-map entry.', error);
            this.showHlsMessage('Pour lire HLS dans ce navigateur, ajoutez hls.js à l’import map de l’application.');
        }
    }

    showHlsMessage(message) {
        const notice = document.createElement('p');
        notice.className = 'neox-media-hls-message';
        notice.setAttribute('role', 'status');
        notice.textContent = message;
        this.previewTarget.appendChild(notice);
    }

    destroyHlsPlayer() {
        this.hlsPlayer?.destroy();
        this.hlsPlayer = null;
    }

    select(media, card) {
        if (this.pickerValue || this.multiSelectMode) {
            if (this.selectedIds.has(media.id)) {
                this.selectedIds.delete(media.id);
                card.classList.remove('selected');
            } else {
                this.selectedIds.add(media.id);
                card.classList.add('selected');
            }
            this.selected = media;
            if (this.multiSelectMode) {
                this.updateMultiSelectButton();
                this.updateBulkActions();
            }
            return;
        }

        this.selected = media;
        this.gridTarget.querySelectorAll('.selected').forEach(el => el.classList.remove('selected'));
        card.classList.add('selected');

        if (this.hasInspectorTarget) {
            this.inspectorTarget.hidden = false;
            this.previewTarget.innerHTML = this.thumbnail(media, { full: true });
            this.mountHlsPlayer(media);
            this.titleTarget.value = media.title || '';
            this.altTarget.value = media.alt || '';
            this.descriptionTarget.value = media.description || '';
            const format = media.hls?.container ? `HLS · ${media.hls.container}` : (media.hls?.format || media.mimeType || media.type);
            const resolution = media.width && media.height ? ` · ${media.width}×${media.height}` : '';
            const duration = Number.isFinite(Number(media.duration)) && Number(media.duration) > 0
                ? ` · ${this.formatDuration(Number(media.duration))}`
                : '';
            this.metaTarget.textContent = `${format} · ${formatFileSize(media.size)}${resolution}${duration}${media.sandboxed ? ` · Sandbox: ${media.riskReason || media.riskLevel}` : ''}`;
            this.updateDownloadButton(media);
        }
    }

    formatDuration(seconds) {
        const total = Math.round(seconds);
        const hours = Math.floor(total / 3600);
        const minutes = Math.floor((total % 3600) / 60);
        const remainder = total % 60;
        return hours > 0
            ? `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(remainder).padStart(2, '0')}`
            : `${minutes}:${String(remainder).padStart(2, '0')}`;
    }

    initTheme() {
        const saved = localStorage.getItem('neox-media-theme') || 'light';
        this.applyTheme(saved);
    }

    toggleTheme() {
        const current = this.element.dataset.theme || 'light';
        this.applyTheme(current === 'dark' ? 'light' : 'dark');
    }

    applyTheme(theme) {
        this.element.dataset.theme = theme;
        localStorage.setItem('neox-media-theme', theme);
        if (this.hasThemeBtnTarget) {
            this.themeBtnTarget.textContent = theme === 'dark' ? '☀️' : '🌙';
        }
    }

    toggleMultiSelect() {
        this.multiSelectMode = !this.multiSelectMode;
        if (!this.multiSelectMode) {
            this.selectedIds.clear();
            this.gridTarget.querySelectorAll('.selected').forEach(el => el.classList.remove('selected'));
        }
        this.updateMultiSelectButton();
        this.updateBulkActions();
    }

    updateMultiSelectButton() {
        const btn = this.element.querySelector('[data-action*="toggleMultiSelect"]');
        if (!btn) return;
        if (this.multiSelectMode) {
            const count = this.selectedIds.size;
            btn.textContent = count > 0 ? `Sélection (${count})` : 'Sélection multiple ✓';
            btn.classList.add('active');
        } else {
            btn.textContent = 'Sélection multiple';
            btn.classList.remove('active');
        }
    }

    updateBulkActions() {
        if (this.hasBulkActionsTarget) {
            this.bulkActionsTarget.hidden = !this.multiSelectMode || this.selectedIds.size === 0;
        }
        const removeBtn = this.element.querySelector('.neox-media-bulk-remove');
        if (removeBtn) {
            removeBtn.hidden = !this.collectionId;
        }
    }

    search() {
        clearTimeout(this.searchTimer);
        this.searchTimer = setTimeout(() => this.load(), 180);
    }

    filterType(event) {
        this.type = event.currentTarget.dataset.type || '';
        this.sandboxed = false;
        this.updateSidebarActive(event.currentTarget);
        this.load();
    }

    filterSandbox(event) {
        this.sandboxed = !this.sandboxed;
        this.type = '';
        this.collectionId = null;
        this.updateSidebarActive(this.sandboxed ? event.currentTarget : null);
        this.load();
    }

    filterSelect(event) {
        this.type = event.currentTarget.value || '';
        this.load();
    }

    updateSidebarActive(activeButton) {
        this.element.querySelectorAll('.neox-media-sidebar button.active').forEach(el => el.classList.remove('active'));
        if (activeButton) activeButton.classList.add('active');
    }
    sortChanged() {
        this.sort = this.sortSelectTarget.value;
        this.load();
    }

    async loadMore() {
        this.offset += this.limit;
        if (this.hasLoadMoreTarget) this.setBtnLoading(this.loadMoreTarget, true);
        await this.load(true);
        if (this.hasLoadMoreTarget) this.setBtnLoading(this.loadMoreTarget, false);
    }

    async save() {
        if (!this.selected) return;
        this.setBtnLoading(this.saveBtnTarget, true);
        try {
            const response = await fetch(this.endpoint(this.updateUrlValue, this.selected.id), {
                method: 'PATCH',
                headers: {
                    'Content-Type': 'application/json',
                    'X-Requested-With': 'XMLHttpRequest',
                    'X-CSRF-Token': this.csrfValue
                },
                body: JSON.stringify({
                    title: this.titleTarget.value,
                    alt: this.altTarget.value,
                    description: this.descriptionTarget.value
                })
            });

            if (!response.ok) {
                swalToast('error', 'Impossible d’enregistrer le média');
                return;
            }

            swalToast('success', 'Média enregistré');

            this.selected.title = this.titleTarget.value;
            this.selected.alt = this.altTarget.value;
            this.selected.description = this.descriptionTarget.value;

            const card = this.gridTarget.querySelector(`[data-id="${this.selected.id}"]`);
            if (card) {
                const titleEl = card.querySelector('strong');
                if (titleEl) titleEl.textContent = this.selected.title || this.selected.name || `#${this.selected.id}`;
            }
        } finally {
            this.setBtnLoading(this.saveBtnTarget, false);
        }
    }

    async remove() {
        if (!this.selected) return;
        if (!window.confirm('Supprimer définitivement ce média ?')) return;

        this.setBtnLoading(this.removeBtnTarget, true);
        try {
            const response = await fetch(this.endpoint(this.deleteUrlValue, this.selected.id), {
                method: 'DELETE',
                headers: {
                    'X-Requested-With': 'XMLHttpRequest',
                    'X-CSRF-Token': this.csrfValue
                }
            });

            if (response.ok) {
                const card = this.gridTarget.querySelector(`[data-id="${this.selected.id}"]`);
                if (card) card.remove();
                this.items = this.items.filter(i => i.id !== this.selected.id);
                this.selected = null;
                if (this.hasInspectorTarget) this.inspectorTarget.hidden = true;
                if (this.items.length === 0 && this.hasEmptyTarget) this.emptyTarget.hidden = false;
            }
        } finally {
            this.setBtnLoading(this.removeBtnTarget, false);
        }
    }

    download() {
        if (!this.selected || !this.selected.url || this.selected.sandboxed) return;

        const link = document.createElement('a');
        link.href = this.selected.url;
        link.download = this.selected.name || this.selected.filename || `media-${this.selected.id}`;
        link.rel = 'noopener';
        document.body.appendChild(link);
        link.click();
        link.remove();
    }

    copyUrl() {
        if (!this.selected) return;
        const url = this.selected.url || '';
        if (!url) return;
        navigator.clipboard.writeText(url).then(() => {
            this.dispatch('url-copied', { detail: { url } });
        });
    }

    updateDownloadButton(media) {
        if (!this.hasDownloadBtnTarget) return;

        const canDownload = Boolean(media.url) && !media.sandboxed;
        this.downloadBtnTarget.disabled = !canDownload;
        this.downloadBtnTarget.title = canDownload
            ? 'Télécharger ce média'
            : 'Téléchargement indisponible pour ce média';
    }

    showUploadError(event) {
        swalToast('error', 'Erreur lors de l\'upload');
    }

    filterCollection(event) {
        const id = event.currentTarget.dataset.collectionId;
        this.collectionId = (id && id !== this.collectionId) ? id : null;

        this.collectionsTarget?.querySelectorAll('.active').forEach(el => el.classList.remove('active'));
        if (this.collectionId) {
            event.currentTarget.classList.add('active');
        }
        this.load();
    }

    async createCollection() {
        const name = window.prompt('Nom de la collection :');
        if (!name || !name.trim()) return;

        try {
            const response = await fetch(this.collectionCreateUrlValue, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'X-Requested-With': 'XMLHttpRequest',
                    'X-CSRF-Token': this.csrfValue
                },
                body: JSON.stringify({ name: name.trim() })
            });

            if (response.ok) {
                const collection = await response.json();
                this.refreshCollections();
            }
        } catch (err) {
            console.error('neox-media-library: createCollection failed', err);
        }
    }

    async refreshCollections() {
        if (!this.hasCollectionsTarget) return;
        try {
            const response = await fetch(this.apiUrlValue.replace('/api', '/collections'), {
                headers: { 'X-Requested-With': 'XMLHttpRequest' }
            });
            if (!response.ok) return;
            const data = await response.json();
            this.collectionsTarget.innerHTML = '';
            if (!data.items || data.items.length === 0) {
                this.collectionsTarget.innerHTML = '<small>Aucune collection</small>';
                return;
            }
            for (const col of data.items) {
                const btn = document.createElement('button');
                btn.type = 'button';
                btn.draggable = true;
                btn.dataset.id = col.id;
                btn.dataset.action = 'neox-media-library#filterCollection';
                btn.dataset.collectionId = col.id;
                btn.textContent = col.name;
                this.collectionsTarget.appendChild(btn);
            }
        } catch (err) {
            console.error('neox-media-library: refreshCollections failed', err);
        }
    }

    async bulkDelete() {
        if (this.selectedIds.size === 0) return;
        const ok = await swalConfirm({
            title: 'Supprimer la sélection',
            text: `${this.selectedIds.size} média(s) seront supprimés.`,
            icon: 'warning',
            confirmButtonText: 'Supprimer',
            confirmButtonColor: '#dc2626',
        });
        if (!ok) return;

        try {
            const response = await fetch(this.bulkDeleteUrlValue, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'X-Requested-With': 'XMLHttpRequest',
                    'X-CSRF-Token': this.csrfValue
                },
                body: JSON.stringify({ ids: [...this.selectedIds] })
            });

            if (response.ok) {
                for (const id of this.selectedIds) {
                    const card = this.gridTarget.querySelector(`[data-id="${id}"]`);
                    if (card) card.remove();
                }
                this.items = this.items.filter(i => !this.selectedIds.has(i.id));
                this.selectedIds.clear();
                this.updateMultiSelectButton();
                this.updateBulkActions();
                if (this.items.length === 0 && this.hasEmptyTarget) this.emptyTarget.hidden = false;
            }
        } catch (err) {
            console.error('neox-media-library: bulkDelete failed', err);
        }
    }

    async bulkAddToCollection(event) {
        if (this.selectedIds.size === 0) return;
        const collectionId = event.currentTarget.dataset.collectionId;
        if (!collectionId) return;

        try {
            const url = this.collectionBulkAddUrlValue.replace('/collections/0/', `/collections/${collectionId}/`);
            const response = await fetch(url, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'X-Requested-With': 'XMLHttpRequest',
                    'X-CSRF-Token': this.csrfValue
                },
                body: JSON.stringify({ ids: [...this.selectedIds] })
            });

            if (response.ok) {
                const result = await response.json();
                swalToast('success', `${result.added} média(s) ajouté(s) à la collection`);
            }
        } catch (err) {
            console.error('neox-media-library: bulkAddToCollection failed', err);
        }
    }

    async bulkRemoveFromCollection() {
        if (this.selectedIds.size === 0 || !this.collectionId) return;
        const ok = await swalConfirm({
            title: 'Retirer de la collection',
            text: `${this.selectedIds.size} média(s) seront retirés de cette collection.`,
            icon: 'warning',
            confirmButtonText: 'Retirer',
            confirmButtonColor: '#dc2626',
        });
        if (!ok) return;

        try {
            const url = this.collectionBulkRemoveUrlValue.replace('/collections/0/', `/collections/${this.collectionId}/`);
            const response = await fetch(url, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'X-Requested-With': 'XMLHttpRequest',
                    'X-CSRF-Token': this.csrfValue
                },
                body: JSON.stringify({ ids: [...this.selectedIds] })
            });

            if (response.ok) {
                const result = await response.json();
                swalToast('success', `${result.removed} média(s) retiré(s) de la collection`);
                this.selectedIds.clear();
                this.updateMultiSelectButton();
                this.updateBulkActions();
                this.load();
            }
        } catch (err) {
            console.error('neox-media-library: bulkRemoveFromCollection failed', err);
        }
    }

    async removeFromCollection(mediaId) {
        if (!this.collectionId) return;

        try {
            const url = this.collectionBulkRemoveUrlValue.replace('/collections/0/', `/collections/${this.collectionId}/`);
            const response = await fetch(url, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'X-Requested-With': 'XMLHttpRequest',
                    'X-CSRF-Token': this.csrfValue
                },
                body: JSON.stringify({ ids: [mediaId] })
            });

            if (response.ok) {
                const card = this.gridTarget.querySelector(`[data-id="${mediaId}"]`);
                if (card) card.remove();
                this.items = this.items.filter(i => i.id !== mediaId);
                if (this.items.length === 0 && this.hasEmptyTarget) this.emptyTarget.hidden = false;
                swalToast('success', 'Média retiré de la collection', 2000);
            }
        } catch (err) {
            console.error('neox-media-library: removeFromCollection failed', err);
        }
    }

    confirmSelection() {
        const detail = {
            ids: [...this.selectedIds],
            media: this.selected
        };
        this.dispatch('selected', { detail });
    }

    setGridLoading(loading) {
        if (this.hasOverlayTarget) this.overlayTarget.hidden = !loading;
    }

    setBtnLoading(btn, loading) {
        if (!btn) return;
        btn.classList.toggle('neox-media-btn-loading', loading);
        btn.disabled = loading;
    }

    endpoint(template, id) {
        return template.replace(/\/0(?=\/?$)/, `/${id}`);
    }

    fileSize(bytes) {
        return formatFileSize(bytes) || '—';
    }

    escape(value) {
        return escapeHtml(value);
    }
}
