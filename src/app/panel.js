'use strict';
const $ = (id) => document.getElementById(id);
const call = (...args) => audioCast.call(...args).catch((err) => notice(err.message));
const rows = new Map();
let state = null;

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

function notice(text) {
  $('notice').textContent = text || '';
  $('notice').hidden = !text;
  if (text) showSettings(false);
}

function describe(s) {
  if (s.problem === 'blocked') return [`This speaker cannot reach your PC. Allow Audio Cast (port ${state.port}) in your firewall.`, true];
  if (s.state === 'retrying') return [`${s.error}. Trying again…`, true];
  const text = {
    idle: [s.isGroup ? 'Speaker group' : s.detail],
    connecting: ['Connecting…'], loading: ['Starting…'], buffering: ['Buffering…'], paused: ['Paused'],
    playing: [s.latency === null ? 'Playing' : `Playing, ${s.latency.toFixed(2)} s behind this PC`],
  }[s.state] || [s.state];
  return [text[0], false];
}

// Rows are updated in place so a slider being dragged or a name being typed is never replaced.
function createRow(id) {
  const name = el('div', { className: 'name', title: 'Double-click to rename' });
  const status = el('div', { className: 'status' });
  const button = el('button');
  const slider = el('input', { type: 'range', min: 0, max: 100 });
  const level = el('span', { className: 'level' });
  const mute = el('button', { className: 'quiet' });
  const rename = el('button', { className: 'quiet', textContent: 'Rename' });
  const remove = el('button', { className: 'quiet', textContent: 'Remove' });
  const controls = el('div', { className: 'controls' }, mute, slider, level);
  const who = el('div', { className: 'who' }, name, status);
  const node = el('li', {}, el('div', { className: 'top' }, who, rename, remove, button), controls);
  const row = { node, current: null, dragging: false };

  const startRename = () => {
    const input = el('input', { className: 'name-input', value: row.current.name, maxLength: 60 });
    input.setAttribute('aria-label', 'New name');
    const finish = (save) => {
      if (!input.isConnected) return;
      input.onblur = null;
      input.replaceWith(name);
      if (save && input.value !== row.current.name) call('rename', id, input.value);
    };
    input.onkeydown = (e) => { if (e.key === 'Enter') finish(true); else if (e.key === 'Escape') finish(false); };
    input.onblur = () => finish(true);
    name.replaceWith(input);
    input.select();
    input.focus();
  };
  name.ondblclick = startRename;
  rename.onclick = startRename;
  remove.onclick = () => call('remove', id);
  button.onclick = () => { notice(''); call(row.current.state === 'idle' ? 'cast' : 'stop', id); };
  mute.onclick = () => call('mute', id, !row.current.muted);
  let timer = null;
  slider.oninput = () => {
    row.dragging = true;
    level.textContent = `${slider.value}%`;
    if (!timer) timer = setTimeout(() => { timer = null; call('volume', id, slider.value / 100); }, 80);
  };
  slider.onchange = () => { row.dragging = false; };

  row.update = (s) => {
    row.current = s;
    const [text, warn] = describe(s);
    const on = s.state !== 'idle';
    node.className = on ? 'on' : '';
    name.textContent = s.name;
    status.textContent = text;
    status.className = warn ? 'status warn' : 'status';
    button.hidden = s.isBrowser;
    button.textContent = on ? 'Stop' : 'Cast';
    button.setAttribute('aria-label', `${button.textContent} ${s.name}`);
    rename.hidden = on || s.isBrowser;
    rename.setAttribute('aria-label', `Rename ${s.name}`);
    remove.hidden = on || !s.isManual;
    controls.hidden = !on || s.volume === null;
    mute.textContent = s.muted ? 'Unmute' : 'Mute';
    slider.setAttribute('aria-label', `Volume of ${s.name}`);
    if (!row.dragging && s.volume !== null) {
      slider.value = Math.round(s.volume * 100);
      level.textContent = `${slider.value}%`;
    }
  };
  return row;
}

function render(next) {
  state = next;
  const list = $('speakers');
  const seen = new Set();
  state.speakers.forEach((s, i) => {
    seen.add(s.id);
    if (!rows.has(s.id)) rows.set(s.id, createRow(s.id));
    const row = rows.get(s.id);
    row.update(s);
    if (list.children[i] !== row.node) list.insertBefore(row.node, list.children[i] || null);
  });
  for (const [id, row] of rows) if (!seen.has(id)) { row.node.remove(); rows.delete(id); }
  $('empty').hidden = state.speakers.length > 0;
  $('cannot-mute').hidden = !state.cannotMute;
  if (state.captureError) notice(`Could not capture sound: ${state.captureError}`);

  $('sync').disabled = Boolean(state.sync) || !state.speakers.some((s) => s.state === 'playing');
  $('sync').textContent = state.sync ? `Listening… ${state.sync.percent}%` : 'Sync speakers';
  for (const box of document.querySelectorAll('[data-setting]')) {
    const key = box.dataset.setting;
    box.checked = key === 'openAtLogin' ? state.openAtLogin : state.settings[key];
  }
  const links = state.listenUrls.join();
  if ($('links').dataset.urls !== links) {
    $('links').dataset.urls = links;
    $('links').replaceChildren(...state.listenUrls.map((url) => {
      const input = el('input', { value: url, readOnly: true });
      input.setAttribute('aria-label', 'Speaker link');
      const copy = el('button', { type: 'button', textContent: 'Copy' });
      copy.onclick = async () => { await call('copy', url); copy.textContent = 'Copied'; setTimeout(() => { copy.textContent = 'Copy'; }, 1500); };
      return el('div', { className: 'inline' }, input, copy);
    }));
  }
}

function showSettings(open) {
  $('settings').hidden = !open;
  $('main').hidden = open;
  $('toggle-settings').textContent = open ? 'Done' : 'Settings';
  $('toggle-settings').setAttribute('aria-expanded', String(open));
  if (open) listSources();
}

async function listSources() {
  const inputs = (await navigator.mediaDevices.enumerateDevices())
    .filter((d) => d.kind === 'audioinput' && !['default', 'communications'].includes(d.deviceId) && d.deviceId);
  const options = [el('option', { value: 'system', textContent: 'Everything this PC plays' })];
  for (const d of inputs) options.push(el('option', { value: d.deviceId, textContent: d.label || 'Audio input' }));
  $('source').replaceChildren(...options);
  $('source').value = state.settings.source;
}

function syncMessage(r) {
  const parts = [];
  if (r.heard.length > 1) {
    parts.push(r.spreadAfter === null
      ? 'The speakers were adjusted, but the check afterwards did not hear all of them. Try once more.'
      : `In sync. The speakers were ${Math.round(r.spreadBefore * 1000)} ms apart, now ${Math.round(r.spreadAfter * 1000)} ms.`);
  } else {
    parts.push(`Measured ${r.heard[0]}. Its delay is shown below.`);
  }
  if (r.missed.length) parts.push(`Not heard: ${r.missed.join(', ')}. Turn it up or move the microphone closer.`);
  return parts.join(' ');
}

$('toggle-settings').onclick = () => showSettings($('settings').hidden);
$('sync').onclick = async () => {
  notice('');
  const result = await call('sync');
  if (result) notice(syncMessage(result));
};
$('source').onchange = (e) => call('set', 'source', e.target.value);
for (const box of document.querySelectorAll('[data-setting]')) {
  box.onchange = () => call('set', box.dataset.setting, box.checked);
}
$('add').onsubmit = async (e) => {
  e.preventDefault();
  try {
    await audioCast.call('add', $('address').value);
    $('address').value = '';
    showSettings(false);
  } catch (err) {
    $('address').setCustomValidity(err.message);
    $('address').reportValidity();
  }
};
$('address').oninput = () => $('address').setCustomValidity('');

audioCast.onState(render);
audioCast.call('state').then(render);
