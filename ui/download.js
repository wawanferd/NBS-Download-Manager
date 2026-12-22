// One window per download: asks how to save it, then shows its progress.
'use strict';

const { getCurrentWindow } = window.__TAURI__.window;

const win = getCurrentWindow();
const info = { headers: [], source: null, nameEdited: false, probeSeq: 0, probeTimer: null };
/** Latest known state of every download, so no event is missed while adding. */
const latest = new Map();
let settings = null;
let currentId = null;

const closeWindow = () => win.close();

/* ---------- Window size follows the content ---------- */

let lastHeight = 0;
function fitWindow() {
  const height = Math.min(Math.ceil($('#root').getBoundingClientRect().height), screen.availHeight - 60);
  if (!height || height === lastHeight) return;
  lastHeight = height;
  invoke('fit_download_window', { height }).catch(console.error);
}

let lastTitle = '';
function setTitle(title) {
  if (title === lastTitle) return;
  lastTitle = title;
  win.setTitle(title).catch(console.error);
}

/* ---------- File info ---------- */

function showInfo(pending) {
  Object.assign(info, { headers: pending.headers, source: pending.source, nameEdited: !!pending.fileName });
  $('#info').hidden = false;
  $('#add-url').value = pending.url;
  $('#add-name').value = pending.fileName || '';
  $('#add-dir').value = settings.downloadDir;
  const conns = settings.defaultConnections;
  renderConnPicker($('#add-conn'), conns, (n) => ($('#add-conn-out').textContent = n));
  $('#add-conn-out').textContent = conns;
  setTile($('#probe-tile'), pending.fileName);
  if (pending.fileName) setTitle(`Download File Info — ${pending.fileName}`);
  if (pending.url) {
    setProbe('loading', { fileName: pending.fileName || host(pending.url), totalSize: pending.fileSize });
    runProbe();
    $('#add-name').focus();
  } else {
    $('#add-url').focus();
  }
}

function setProbe(kind, data = {}) {
  $('#probe').dataset.state = kind;
  const title = $('#probe-title');
  const meta = $('#probe-meta');
  if (kind === 'idle') {
    title.textContent = 'New download';
    meta.innerHTML = '';
  } else if (kind === 'loading') {
    if (data.fileName) title.textContent = data.fileName;
    meta.innerHTML = `<span class="tag">${data.totalSize ? fmtBytes(data.totalSize) : 'Checking link…'}</span>`;
  } else if (kind === 'error') {
    meta.innerHTML = `<span class="probe-error">${escapeHtml(data.message)}. You can still try to download it.</span>`;
  } else {
    title.textContent = data.fileName;
    const tags = [`<span class="tag">${data.totalSize != null ? fmtBytes(data.totalSize) : 'Unknown size'}</span>`];
    tags.push(data.resumable ? '<span class="tag ok">Resumable</span>' : '<span class="tag warn">No resume · single connection</span>');
    if (data.contentType) tags.push(`<span class="tag">${escapeHtml(data.contentType.split(';')[0])}</span>`);
    meta.innerHTML = tags.join('');
  }
  title.title = title.textContent;
}

async function runProbe() {
  const url = $('#add-url').value.trim();
  const seq = ++info.probeSeq;
  if (!isUrl(url)) return setProbe('idle');
  try {
    const result = await invoke('probe_url', { url, headers: info.headers });
    if (seq !== info.probeSeq) return;
    if (!info.nameEdited) $('#add-name').value = result.fileName;
    const fileName = $('#add-name').value.trim() || result.fileName;
    setProbe('ok', { ...result, fileName });
    setTile($('#probe-tile'), fileName);
    setTitle(`Download File Info — ${fileName}`);
  } catch (e) {
    if (seq === info.probeSeq) setProbe('error', { message: String(e) });
  }
}

async function addDownload(start) {
  const url = $('#add-url').value.trim();
  if (!isUrl(url)) {
    toast('Please enter a valid http(s) link', 'error');
    return $('#add-url').focus();
  }
  const kb = Number($('#add-limit').value || 0);
  const buttons = [$('#add-now'), $('#add-later')];
  buttons.forEach((b) => (b.disabled = true));
  try {
    const d = await call('add_download', {
      request: {
        url,
        fileName: $('#add-name').value.trim() || null,
        saveDir: $('#add-dir').value.trim() || null,
        connections: Number($('#add-conn').dataset.value),
        speedLimit: kb > 0 ? Math.round(kb * 1024) : null,
        headers: info.headers,
        start,
        source: info.source,
      },
    });
    if (start && settings.showProgressWindow) showProgress(latest.get(d.id) || d);
    else closeWindow();
  } catch {
    buttons.forEach((b) => (b.disabled = false));
  }
}

/* ---------- Progress ---------- */

function showProgress(d) {
  info.probeSeq++;
  currentId = d.id;
  $('#info').hidden = true;
  $('#progress').hidden = false;
  render(d);
}

function render(d) {
  const done = d.status === 'completed';
  const live = d.status === 'downloading';
  const pct = Math.floor(progress(d) * 100);
  const known = done || d.totalSize != null;

  if ($('#p-name').textContent !== d.fileName) {
    $('#p-name').textContent = d.fileName;
    $('#p-name').title = d.fileName;
    setTile($('#p-tile'), d.fileName);
  }
  $('#p-host').textContent = host(d.url);
  $('#p-status').textContent = STATUS_LABEL[d.status];
  $('#p-status').className = `status-tag ${d.status}`;
  $('#p-pct').textContent = known ? `${pct}%` : fmtBytes(d.downloaded);
  $('#p-bytes').textContent = done
    ? fmtBytes(d.totalSize ?? d.downloaded)
    : known
      ? `${fmtBytes(d.downloaded)} of ${fmtBytes(d.totalSize)}`
      : 'Unknown size';
  renderSegmap($('#p-segmap'), d);
  $('#p-speed').textContent = live ? fmtSpeed(d.speed) : '—';
  $('#p-eta').textContent = live ? fmtEta(d.eta) : '—';
  $('#p-conns').textContent = done ? '—' : `${d.activeConnections} / ${d.totalSize != null && !d.resumable ? 1 : d.connections}`;
  $('#p-resume').textContent = d.totalSize == null && !d.segments.length ? '—' : d.resumable ? 'Yes' : 'No';
  $('#p-path').textContent = d.finalPath || d.saveDir;
  $('#p-path').title = $('#p-path').textContent;
  $('#p-error').hidden = !d.error;
  if (d.error) $('#p-error').innerHTML = `${icon('alert')}<span>${escapeHtml(d.error)}</span>`;

  const [ic, label] = canPause(d) ? ['pause', 'Pause'] : done ? ['external', 'Open file'] : ['play', d.status === 'failed' ? 'Retry' : 'Resume'];
  const toggle = $('#p-toggle');
  if (toggle.dataset.label !== label) {
    toggle.dataset.label = label;
    toggle.innerHTML = `${icon(ic)}<span>${label}</span>`;
  }
  // Closing never stops the download, so say "Hide" while it is running.
  $('#p-close').textContent = canPause(d) ? 'Hide' : 'Close';
  setTitle(done ? `Download complete — ${d.fileName}` : known ? `${pct}% ${d.fileName}` : d.fileName);
}

function onUpdate(d) {
  if (currentId === d.id) render(d);
  else if (currentId === null) latest.set(d.id, d);
}

async function toggleDownload() {
  const label = $('#p-toggle').dataset.label;
  if (label === 'Pause') return call('pause_download', { id: currentId });
  if (label !== 'Open file') return call('resume_download', { id: currentId });
  await call('open_download', { id: currentId });
  closeWindow();
}

/* ---------- Wiring ---------- */

function bindUi() {
  hydrateIcons();
  new ResizeObserver(fitWindow).observe($('#root'));

  $('#info').addEventListener('submit', (e) => {
    e.preventDefault();
    if (!$('#add-now').disabled) addDownload(true);
  });
  $('#add-later').addEventListener('click', () => addDownload(false));
  $('#add-cancel').addEventListener('click', closeWindow);
  $('#add-url').addEventListener('input', () => {
    // The captured cookies and referrer belong to the original link only.
    info.headers = [];
    clearTimeout(info.probeTimer);
    info.probeTimer = setTimeout(() => {
      if (isUrl($('#add-url').value)) setProbe('loading');
      runProbe();
    }, 450);
  });
  $('#add-name').addEventListener('input', (e) => {
    info.nameEdited = e.target.value.trim() !== '';
    setTile($('#probe-tile'), e.target.value);
  });
  $('#add-browse').addEventListener('click', async () => {
    const dir = await call('pick_folder', { current: $('#add-dir').value });
    if (dir) $('#add-dir').value = dir;
  });

  $('#p-toggle').addEventListener('click', toggleDownload);
  $('#p-folder').addEventListener('click', () => call('reveal_download', { id: currentId }));
  $('#p-close').addEventListener('click', closeWindow);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeWindow();
  });
}

async function init() {
  bindUi();
  await Promise.all([
    listen('download://updated', (e) => onUpdate(e.payload)),
    listen('download://progress', (e) => e.payload.forEach(onUpdate)),
    listen('download://completed', (e) => onUpdate(e.payload)),
    listen('download://removed', (e) => {
      if (e.payload === currentId) closeWindow();
    }),
  ]);
  settings = await invoke('get_settings');
  document.documentElement.dataset.theme = settings.theme;
  const { pending, download } = await invoke('download_window_state');
  if (download) showProgress(latest.get(download.id) || download);
  else showInfo(pending);
}

init().catch((e) => {
  console.error(e);
  toast(`Failed to open: ${e}`, 'error', 10000);
});
