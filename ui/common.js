// Shared by the main window (app.js) and the per-download windows (download.js).
'use strict';

const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const ACTIVE = new Set(['connecting', 'downloading', 'merging']);
const STATUS_LABEL = {
  queued: 'Queued',
  connecting: 'Connecting',
  downloading: 'Downloading',
  paused: 'Paused',
  merging: 'Merging',
  completed: 'Complete',
  failed: 'Failed',
};

const CATEGORIES = {
  archive: { label: 'Compressed', icon: 'archive', ext: ['zip', 'rar', '7z', 'tar', 'gz', 'tgz', 'bz2', 'xz', 'zst', 'cab'] },
  video: { label: 'Video', icon: 'video', ext: ['mp4', 'mkv', 'avi', 'mov', 'webm', 'flv', 'wmv', 'm4v', 'ts', 'mpg', 'mpeg'] },
  audio: { label: 'Music', icon: 'music', ext: ['mp3', 'flac', 'wav', 'ogg', 'm4a', 'aac', 'opus', 'wma'] },
  app: { label: 'Program', icon: 'program', ext: ['exe', 'msi', 'dmg', 'pkg', 'deb', 'rpm', 'appimage', 'apk', 'iso', 'img', 'bin', 'jar'] },
  doc: { label: 'Document', icon: 'fileText', ext: ['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt', 'odt', 'ods', 'epub', 'csv', 'md', 'rtf'] },
  image: { label: 'Image', icon: 'image', ext: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'tiff', 'heic', 'avif', 'psd'] },
  other: { label: 'File', icon: 'file', ext: [] },
};

/* ---------- Helpers ---------- */

function fmtBytes(n) {
  if (n == null || Number.isNaN(n)) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n.toFixed(i === 0 ? 0 : n < 10 ? 2 : n < 100 ? 1 : 0)} ${units[i]}`;
}
const fmtSpeed = (n) => `${fmtBytes(n || 0)}/s`;

function fmtEta(s) {
  if (s == null) return '—';
  if (s < 60) return `${s} sec`;
  if (s < 3600) return `${Math.floor(s / 60)} min ${s % 60} sec`;
  const h = Math.floor(s / 3600);
  if (h >= 48) return `${Math.floor(h / 24)} d ${h % 24} h`;
  return `${h} h ${Math.floor((s % 3600) / 60)} min`;
}

function fmtDate(ms, long = false) {
  if (!ms) return '—';
  const d = new Date(ms);
  const today = new Date();
  if (!long && d.toDateString() === today.toDateString()) return `Today, ${d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}`;
  return d.toLocaleString(undefined, long ? { dateStyle: 'medium', timeStyle: 'short' } : { year: 'numeric', month: '2-digit', day: '2-digit' });
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function category(name) {
  const ext = (name || '').includes('.') ? name.split('.').pop().toLowerCase() : '';
  return Object.keys(CATEGORIES).find((k) => CATEGORIES[k].ext.includes(ext)) || 'other';
}

function host(url) {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}

function setTile(el, name) {
  const cat = category(name);
  const size = el.classList.contains('ftile-lg') ? ' ftile-lg' : '';
  el.className = `ftile${size} cat-${cat}`;
  el.innerHTML = icon(CATEGORIES[cat].icon);
}

const isUrl = (s) => /^https?:\/\/\S+$/i.test((s || '').trim());
const progress = (d) => (d.status === 'completed' ? 1 : d.totalSize ? Math.min(1, d.downloaded / d.totalSize) : 0);

/* ---------- Toasts & commands ---------- */

function toast(message, type = 'info', timeout = 3800) {
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.innerHTML = `${icon(type === 'success' ? 'checkCircle' : type === 'error' ? 'alert' : 'info')}<span>${escapeHtml(message)}</span>`;
  $('#toasts').append(el);
  setTimeout(() => {
    el.classList.add('hide');
    setTimeout(() => el.remove(), 250);
  }, timeout);
}

async function call(cmd, args) {
  try {
    return await invoke(cmd, args);
  } catch (e) {
    toast(String(e), 'error', 6000);
    throw e;
  }
}

/* ---------- Shared widgets ---------- */

/** 1–8 connection picker. */
function renderConnPicker(container, value, onChange) {
  if (container.children.length !== 8) {
    container.innerHTML = '';
    for (let i = 1; i <= 8; i++) {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = i;
      b.addEventListener('click', () => {
        renderConnPicker(container, i, container._onChange);
        container._onChange?.(i);
      });
      container.append(b);
    }
  }
  container._onChange = onChange;
  container.dataset.value = value;
  [...container.children].forEach((b, i) => {
    b.classList.toggle('on', i + 1 < value);
    b.classList.toggle('current', i + 1 === value);
  });
}

function canResume(d) {
  return d.status === 'paused' || d.status === 'failed';
}
function canPause(d) {
  return ACTIVE.has(d.status) || d.status === 'queued';
}

function renderSegmap(map, d) {
  const done = d.status === 'completed';
  map.classList.toggle('done', done);
  const total = d.totalSize || 0;
  const segs = done || !total ? [{ start: 0, len: 1, downloaded: done ? 1 : 0, merged: false, active: false }] : d.segments;
  const size = done || !total ? 1 : total;
  while (map.children.length > segs.length) map.lastChild.remove();
  while (map.children.length < segs.length) {
    const s = document.createElement('div');
    s.className = 'seg';
    s.innerHTML = '<i></i>';
    map.append(s);
  }
  segs.forEach((s, i) => {
    const el = map.children[i];
    const len = s.len ?? 0;
    el.style.left = `${(s.start / size) * 100}%`;
    el.style.width = `${(len / size) * 100}%`;
    el.firstChild.style.width = `${len ? Math.min(100, (s.downloaded / len) * 100) : 100}%`;
    el.classList.toggle('active', !!s.active && d.status === 'downloading');
    el.classList.toggle('merged', !!s.merged);
  });
}
