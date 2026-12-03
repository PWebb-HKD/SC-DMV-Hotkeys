/**
 * Shared popup controller for number entry, credentials, queue restart,
 * errors, and record alerts. The worker owns the pending job; this view only validates
 * user input, renders plain text, and submits the panel ID with the response.
 */
import {COMMANDS, normalize} from './core.js';
import {safeDriverIdentity} from './driver-identity.js';
import {fitRecordAlert} from './record-alert-layout.js';
import {markDemo} from './demo-label.js';
import {popupTimer} from './popup-timer.js';
const $ = id => document.getElementById(id), id = new URL(location.href).searchParams.get('id');
let data, timer, unlocking = false, submitted = false, closed = false, barcodeChoice;
const port = chrome.runtime.connect({name: 'panel'});
const heartbeat = setInterval(() => { try { port.postMessage({type: 'heartbeat'}); } catch {} }, 15000);
/** Unwrap the worker response envelope and route rejected requests to the panel error display. */
async function send(message) { const r = await chrome.runtime.sendMessage(message); if (!r?.ok) throw new Error(r?.error || 'Extension unavailable.'); return r.value; }
/** Stop the panel heartbeat and any status audio before closing the popup. */
async function close() {
  if (closed) return;
  closed = true;
  clearInterval(heartbeat);
  timer?.stop();
  if (data?.type === 'record-alert') await send({type: 'stop-audio', id}).catch(() => {});
  window.close();
}
function showTimer(label, duration, expiresAt) {
  const extend = $('extendTimer');
  $('panelTiming').hidden = false;
  label.hidden = false;
  // Worker-owned prompts close from their own deadline so the pending request can report expiration.
  timer = popupTimer(duration, seconds => { label.textContent = `Closes in ${seconds} seconds. Press Esc to dismiss.`; }, expiresAt ? () => {} : close);
  timer.start(expiresAt);
  extend.onclick = async () => {
    if (closed) return;
    if (!expiresAt) { timer.extend(); return; }
    extend.disabled = true;
    try {
      const deadline = await send({type: 'panel-extend', id});
      if (!closed) timer.start(deadline);
    } catch (error) { $('error').textContent = error.message; }
    finally { extend.disabled = false; }
  };
}
window.addEventListener('pagehide', () => { clearInterval(heartbeat); timer?.stop(); });
$('cancel').onclick = close;
$('barcodeEdit').onclick = () => { barcodeChoice = 'edit'; $('form').requestSubmit(); };
$('barcodeBlanks').onclick = () => { barcodeChoice = 'blank'; $('form').requestSubmit(); };
document.addEventListener('keydown', event => { if (event.key === 'Escape') { event.preventDefault(); close(); } });
$('save').onchange = () => { $('savePassArea').hidden = !$('save').checked; };
// Destructive vault reset requires an explicit warning and confirmation before the worker request.
$('clearSavedInfo').onclick = async () => {
  if (!window.confirm('Delete the saved credentials and encrypted vault? All blacklisted numbers will also be deleted and must be re-entered before blacklist protection is enabled again. Session search history and cached reports will also be cleared. This cannot be undone.')) return;
  $('clearSavedInfo').disabled = true;
  try { await send({type: 'clear-saved-user-info', confirmed: true}); await close(); }
  catch (error) { $('error').textContent = error.message; $('clearSavedInfo').disabled = false; }
};
// Switching login entry mode retains the blacklist and requires the current vault unlock when necessary.
$('useNew').onclick = () => { unlocking = false; $('unlockArea').hidden = !data.unlockOnly; $('useNew').hidden = true; $('newCredentials').hidden = false; if (data.hasVault) { $('save').checked = true; $('save').disabled = true; $('savePassArea').hidden = true; $('message').hidden = false; $('message').textContent = (data.unlockOnly ? 'Unlock the blacklist with the vault passphrase above. ' : '') + 'Using different credentials replaces the saved login in this vault. Your blacklist and vault passphrase are retained.'; } $('user').focus(); };
// Render the worker-selected panel type; report messages always enter the DOM as text.
try {
  data = await send({type: 'panel-data', id});
  markDemo(data?.demo);
  if (!data) { window.close(); } else {
    if (data.type === 'input') {
      $('title').textContent = COMMANDS[data.command].prompt; $('inputArea').hidden = false;
      $('valueLabel').textContent = COMMANDS[data.command].label; $('value').focus();
      showTimer($('countdown'), 90000);
    } else if (data.type === 'record-alert') {
      let allowAlertScrolling = () => {};
      const wireFollowUp = (button, request, enabled = true) => {
        button.type = 'button';
        button.disabled = !enabled;
        button.dataset.recordAction = '';
        button.onclick = async () => {
          if (closed) return;
          const buttons = [...document.querySelectorAll('[data-record-action]:enabled')];
          buttons.forEach(control => control.disabled = true);
          $('error').textContent = '';
          try { await send({...request, id}); }
          catch (error) { $('error').textContent = error.message; }
          finally { buttons.forEach(control => control.disabled = false); }
        };
      };
      const followUpButton = (action, label, enabled) => {
        const button = document.createElement('button');
        button.textContent = label;
        wireFollowUp(button, {type: 'alert-follow-up', action}, enabled);
        return button;
      };
      document.body.classList.add('status-panel', `status-${data.tone}`);
      if (data.blacklist) document.body.classList.add('blacklist-panel');
      document.title = `${data.demo?'DEMO · ':''}${data.sections?.[0]?.title || 'Record status'} · SC DMV Hotkeys`;
      $('title').hidden = true; $('banner').textContent = data.subject || 'SCDMV RECORD STATUS';
      $('recordAlert').hidden = false;
      for (const section of data.sections || []) {
        const block = document.createElement('section'); block.className = 'record-status-section';
        if (section.title) { const title = document.createElement('h2'); title.className = 'record-status-title'; title.textContent = section.title; block.append(title); }
        if (section === data.sections[0] && data.recordType === 'license' && !data.blacklist) {
          const identity = safeDriverIdentity(data.driverIdentity);
          if (identity) {
            const card = document.createElement('div'); card.className = 'record-driver-identity';
            if (identity.photo) {
              const image = document.createElement('img'); image.className = 'record-driver-photo';
              image.alt = 'Driver photo from the driving record'; image.src = identity.photo;
              image.addEventListener('error', () => { image.hidden = true; }); card.append(image);
            } else {
              const missing = document.createElement('p'); missing.textContent = identity.noPhoto ? 'No photo available' : 'Photo unavailable'; card.append(missing);
            }
            const name = document.createElement('p'); name.className = 'record-driver-name';
            name.textContent = identity.name || 'Name unavailable'; card.append(name); block.append(card);
          }
        }
        for (const warning of section.warnings || []) {
          const p = document.createElement('p'); p.className = 'record-status-title record-status-warning';
          p.textContent = warning; block.append(p);
        }
        // Privilege qualifiers share the status heading's appearance and stay out of audio.
        for (const qualifier of section.qualifiers || []) {
          const p = document.createElement('p'); p.className = 'record-status-title record-status-qualifier';
          p.textContent = qualifier; block.append(p);
        }
        for (const line of section.lines || []) {
          const p = document.createElement('p');
          // Give the TAL qualifier the valid heading's appearance while keeping it display-only.
          p.className = section.title === 'VALID LICENSE' && line === 'TEMPORARY ALCOHOL LICENSE'
            ? 'record-status-title record-status-qualifier' : 'record-status-line';
          p.textContent = line; block.append(p);
        }
        if (section.listTitle) { const label = document.createElement('h3'); label.className = 'record-reasons-title'; label.textContent = section.listTitle; block.append(label); }
        if (section.columns?.length) {
          const columns = document.createElement('div'); columns.className = 'record-suspension-columns';
          for (const column of section.columns) {
            const group = document.createElement('div'); group.className = 'record-suspension-column';
            const title = document.createElement('h4'); title.textContent = column.title; group.append(title);
            const list = document.createElement('ul'); list.className = 'record-status-list';
            for (const [index, text] of (column.items || []).entries()) {
              const item = document.createElement('li'), occurrences = column.groups?.[index]?.occurrences;
              if (!occurrences?.length) item.textContent = text;
              else {
                const details = document.createElement('details'); details.className = 'record-suspension-details';
                const summary = document.createElement('summary'); summary.textContent = text; details.append(summary);
                const pane = document.createElement('div'); pane.className = 'record-suspension-occurrences';
                for (const occurrence of occurrences) {
                  const row = document.createElement('div'); row.className = 'record-suspension-occurrence';
                  const heading = document.createElement('h5'); heading.textContent = occurrence.reason; row.append(heading);
                  const fields = [];
                  if (occurrence.ticket) fields.push(`Ticket #: ${occurrence.ticket}`);
                  const period = occurrence.revocation === true ? 'Revocation' : 'Suspension';
                  fields.push(`${period} Begin: ${occurrence.begin || 'Unavailable'}`, `${period} End: ${occurrence.end || 'Unavailable'}`, `Violation Date: ${occurrence.violationDate || 'Unavailable'}`);
                  const line = document.createElement('p'); line.textContent = fields.join(' · '); row.append(line); pane.append(row);
                }
                details.append(pane);
                details.addEventListener('toggle', () => { timer?.renew(); allowAlertScrolling(); });
                item.append(details);
              }
              list.append(item);
            }
            if (!column.items?.length) { const item = document.createElement('li'); item.textContent = 'None'; list.append(item); }
            group.append(list); columns.append(group);
          }
          block.append(columns);
        } else if (section.items?.length) {
          const list = document.createElement('ul'); list.className = 'record-status-list';
          for (const text of section.items) { const item = document.createElement('li'); item.textContent = text; list.append(item); }
          block.append(list);
        }
        $('recordAlert').append(block);
      }
      if (data.recordType === 'plate' && data.vehicle) {
        const details = document.createElement('div'); details.className = 'record-vehicle-details';
        for (const [field, label] of [['make', 'Make'], ['model', 'Model'], ['year', 'Year'], ['body', 'Body style']]) {
          const value = document.createElement('p'); value.textContent = `${label}: ${data.vehicle[field] || 'Unavailable'}`; details.append(value);
        }
        $('recordAlert').append(details);
      }
      if(data.recordType==='plate'&&!data.blacklist&&data.owners?.length) {
        const owners=document.createElement('section');owners.className='record-owners';
        const heading=document.createElement('h3');heading.textContent=data.owners.length===1?'Registered owner':'Registered owners';owners.append(heading);
        const list=document.createElement('ol');list.className='record-owner-list';
        for(const [ownerIndex,owner] of data.owners.entries()) {
          const row=document.createElement('li');row.className='record-owner';
          const ownerHeading=document.createElement('div');ownerHeading.className='record-owner-heading';
          const request = {type: 'alert-owner-search', ownerIndex};
          const name=document.createElement(owner.number?'button':'p');name.className='record-owner-name';name.textContent=owner.name||'Name unavailable';
          if(owner.number) {
            name.classList.add('record-owner-search');name.title='Run a customer-number search for this owner';
            wireFollowUp(name, request);
          }
          const license = document.createElement('button');
          license.className = 'record-owner-license';
          license.textContent = 'Run license';
          wireFollowUp(license, request, !!owner.number);
          license.setAttribute('aria-label', `Run license for ${owner.name || 'registered owner'}`);
          ownerHeading.append(name, license);
          const address=document.createElement('p');address.className='record-owner-address';address.textContent=owner.address||'Address unavailable';
          row.append(ownerHeading,address);list.append(row);
        }
        owners.append(list);$('recordAlert').append(owners);
      }
      if (!data.blacklist && ['plate', 'license'].includes(data.recordType)) {
        const enabled = action => data.followUps?.includes(action) === true;
        const footer = document.createElement('div'); footer.className = 'record-follow-ups';
        const actions = document.createElement('div'); actions.className = 'record-action-row';
        if (data.recordType === 'plate') {
          actions.append(followUpButton('owners', 'Run registered owners', enabled('owners')));
        } else {
          actions.append(followUpButton('address', 'Customers at same residence', enabled('address')),
            followUpButton('scutties', 'SCUTTIES', enabled('scutties')));
        }
        footer.append(actions);
        if (data.queuePosition) {
          const queue = document.createElement('div'); queue.className = 'record-action-row';
          const position = document.createElement('span');
          const {position: index, total} = data.queuePosition;
          position.textContent = `${index} of ${total} queued customer ${total === 1 ? 'number' : 'numbers'}`;
          queue.append(followUpButton('previous', 'Previous', enabled('previous')), position,
            followUpButton('next', 'Next', enabled('next')));
          footer.append(queue);
        }
        $('submit').before(footer);
      }
      $('cancel').hidden = true; $('submit').textContent = 'Close'; $('submit').focus({preventScroll: true});
      showTimer($('alertCountdown'), data.autoCloseMs || 90000);
      allowAlertScrolling = fitRecordAlert();
    } else if (data.type === 'credentials') {
      $('title').textContent = data.setupOnly ? 'Create login and blacklist vault' : data.unlockOnly ? 'Unlock login and blacklist' : data.hasVault ? 'Unlock saved DMV login' : 'DMV login needed';
      $('useNew').hidden = false;
      if (data.encryptedRequired) { $('save').checked = true; $('save').disabled = true; $('savePassArea').hidden = false; }
      $('credentialsArea').hidden = false; $('submit').textContent = 'Continue';
      unlocking = data.hasVault; $('unlockArea').hidden = !unlocking; $('newCredentials').hidden = unlocking;
      (unlocking ? $('unlockPass') : $('user')).focus();
    } else {
      $('title').textContent = data.type === 'barcode-owner-incomplete' ? 'Incomplete owner information' : data.type === 'restart' ? 'Queue complete' : 'SC DMV Hotkeys';
      $('message').hidden = false; $('message').textContent = data.message;
      $('submit').textContent = data.type === 'barcode-owner-incomplete' ? (data.hasNext ? 'Use next owner' : 'Generate with blanks') : data.type === 'restart' ? 'Start again' : 'OK';
      $('barcodeEdit').hidden = data.type !== 'barcode-owner-incomplete';
      $('barcodeBlanks').hidden = data.type !== 'barcode-owner-incomplete' || !data.hasNext;
      $('cancel').hidden = data.type === 'notice'; $('submit').focus();
    }
    if (data.expiresAt) showTimer($('countdown'), data.autoCloseMs, data.expiresAt);
  }
} catch (e) { $('title').textContent = 'Unable to open panel'; $('error').textContent = e.message; }
// Lock double-submission locally, while the worker independently validates the panel job.
$('form').onsubmit = async event => {
  event.preventDefault(); if (!data || submitted) return;
  if (data.type === 'record-alert') { await close(); return; }
  $('error').textContent = '';
  const request = {type: 'panel-submit', id, value: data.type === 'barcode-owner-incomplete' ? barcodeChoice || (data.hasNext ? 'next' : 'blank') : true};
  try {
    if (data.type === 'input') { request.value = normalize(data.command, $('value').value); if (!request.value) { await close(); return; } }
    if (data.type === 'credentials') Object.assign(request, {unlock: unlocking, user: $('user').value, password: $('password').value, save: $('save').checked, passphrase: unlocking ? $('unlockPass').value : $('savePass').value});
    if (data.type === 'credentials' && data.unlockOnly && !unlocking) request.blacklistPassphrase = $('unlockPass').value;
    submitted = true; $('submit').disabled = true;
    await send(request); await close();
  } catch (error) { submitted = false; $('submit').disabled = false; $('error').textContent = error.message; if (data.type === 'input') { $('value').select(); $('value').focus(); } }
};
