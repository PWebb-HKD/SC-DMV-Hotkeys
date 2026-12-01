/**
 * Portal workflow layer: select a tab, establish a session, submit a search, and
 * discover its results. ctx carries cancellation plus UI callbacks owned by the
 * service worker. All asynchronous browser operations must remain run-guarded.
 */
import {ERROR_SELECTOR, samePage, isPortal, isPdf, isPortalErrorPage, loginSucceeded} from './core.js';
import {pageOperation} from './page.js';
import {guardedApi} from './run.js';
import {watchResults} from './results.js';
import {environmentOf,memberPage,sameAuthority} from './environment.js';

const LOGOFF = '#ContentPlaceHolder1_menuContainer > div > div:nth-child(1) > div:nth-child(1) > div.panel-body > ul > li:nth-child(1) > a';
const USER = '#ContentPlaceHolder1_userNameText', PASS = '#ContentPlaceHolder1_passwordText';
const api = ctx => guardedApi(ctx?.browserApi || chrome, ctx?.run);
/** Wait through the active run so Stop releases callers even during a synchronization delay. */
export const delay = (ms, ctx) => ctx?.run ? ctx.run.step(() => new Promise(resolve => setTimeout(resolve, ms))) : new Promise(resolve => setTimeout(resolve, ms));
/** Run one self-contained DOM operation in the page MAIN world and return its result. */
export async function evaluate(tabId, op, args = {}, ctx) {
  if(environmentOf(ctx).demo&&ctx?.demoOperation)return ctx.demoOperation(tabId,op,args,ctx.run);
  const results = await api(ctx).scripting.executeScript({target: {tabId}, world: 'MAIN', func: pageOperation, args: [op, {...args,demo:environmentOf(ctx).demo,demoRoot:environmentOf(ctx).demo?environmentOf(ctx).root:undefined}]});
  if (!results.length) throw new Error('The page could not be accessed.');
  return results[0].result;
}
/** A visible DMV error on a requested search page is a completed failed attempt,
 * distinct from login failures, cancellation, or inability to access the page. */
export class PortalSearchError extends Error {
  constructor(message) { super(message); this.name = 'PortalSearchError'; }
}
/** Surface visible portal failures, invalidate stale session hints, and distinguish completed search failures from login errors. */
async function checkPageErrors(page, searchPages = [], ctx) {
  if(page.demoTimeout)throw new Error('The demonstration search timed out. No report was generated. Run the search again.');
  const fatal = page.portalError || isPortalErrorPage(page.url,environmentOf(ctx));
  if (!page.errors.length && !fatal) return;
  // A server failure invalidates the warm-session hint, but must not resubmit
  // a transaction that may already have reached the DMV.
  if (fatal) await api(ctx).storage.session.set({lastQuery: 0});
  const ErrorType = searchPages.length && (fatal || searchPages.some(url => samePage(page.url, url))) ? PortalSearchError : Error;
  throw new ErrorType(page.errors.join('\n') || 'The DMV returned an unexpected error page.');
}
/** Read controls and visible errors through the shared, self-contained DOM adapter. */
async function state(tabId, selector, ctx) {
  try{return await evaluate(tabId, 'state', {selector, errorSelector: ERROR_SELECTOR}, ctx);}
  catch(error){
    ctx?.run?.check();
    // A read can race a committed redirect even after tabs.get reports complete.
    // Poll again without replaying the click, credentials or query submission.
    if(!/frame.*removed|context.*invalidated|document.*unloaded|execution context.*destroyed/i.test(error.message))throw error;
    return {url:'',errors:[],present:false,enabled:false,presentSelectors:[]};
  }
}
/** Activate a page control; tolerate only the frame-unload race caused by navigation. */
async function click(tabId, selector, ctx) {
  try { await evaluate(tabId, 'click', {selector}, ctx); }
  catch (e) { if (!/frame.*removed|context.*invalidated|document.*unloaded/i.test(e.message)) throw e; }
}
/** Poll until a truthy result or deadline; cancellation is checked across every await. */
async function until(fn, description, ms = 60000, ctx) {
  const end = Date.now() + ms;
  while (Date.now() < end) { ctx?.run?.check(); const v = await fn(); ctx?.run?.check(); if (v) return v; await delay(350, ctx); }
  throw new Error(`Timed out waiting for ${description}. The site may need your attention.`);
}
/** Wait for a completed page with controls, surfacing visible website errors. */
async function ready(tabId, selector, ctx, searchPage) {
  const environment=environmentOf(ctx),LOGIN=environment.login;
  return until(async () => {
    const tab = await api(ctx).tabs.get(tabId);
    if (tab.status !== 'complete') return false;
    let s; try { s = await state(tabId, selector, ctx); } catch { ctx?.run?.check(); return false; }
    await checkPageErrors(s, searchPage ? [searchPage] : [], ctx);
    if (samePage(s.url, LOGIN)) throw new Error('Your DMV session has expired. Run the command again to sign in.');
    return s.present && s.enabled!==false && s;
  }, 'the search page controls', 60000, ctx);
}
/** Keep Chrome's generic navigation rejection attributable to a workflow stage.
 * Do not retry here: this adapter also serves already-started transactions. */
export async function navigateTab(tabId, url, ctx, stage) {
  try { return await api(ctx).tabs.update(tabId, {url}); }
  catch (error) {
    ctx?.run?.check();
    if (/^Navigation rejected\.?$/i.test(error.message)) throw new Error(`Chrome rejected navigation while ${stage}. Run the search again.`, {cause:error});
    throw error;
  }
}
/** Navigate to a known form and surface completed-page errors while waiting for its URL. */
async function navigate(tabId, url, ctx) {
  await navigateTab(tabId, url, ctx, 'loading the DMV search page');
  await until(async () => {
    const t = await api(ctx).tabs.get(tabId);
    if (t.status !== 'complete') return false;
    await checkPageErrors(await state(tabId, undefined, ctx), [], ctx);
    return samePage(t.url, url);
  }, 'the page to load', 60000, ctx);
}
/** Activate the tab and restore/focus its window before automation and on results/errors. */
export async function focusTab(tabId, ctx) {
  if (ctx?.queryTask) return; // Dedicated transport owns its page; never focus/restore user windows.
  const tab = await api(ctx).tabs.get(tabId);
  await api(ctx).tabs.update(tabId, {active: true});
  const win = await api(ctx).windows.get(tab.windowId);
  if (win.state === 'minimized') await api(ctx).windows.update(win.id, {state: 'normal'});
  await api(ctx).windows.update(win.id, {focused: true});
}
/** Reuse a portal tab but exclude PDF results, preserving those reports for follow-ups. */
export async function portalTab(ctx) {
  const environment=environmentOf(ctx),LOGIN=environment.login;
  if (ctx?.queryTask) return api(ctx).tabs.get(ctx.queryTask.tabId);
  const {portalId} = await api(ctx).storage.session.get('portalId');
  const tabs = (await api(ctx).tabs.query({url: `${environment.origin}/*`})).filter(t => isPortal(t.url,environment));
  const target = tabs.find(t => t.id === portalId) || tabs.find(t => t.active) || tabs.sort((a,b) => (b.lastAccessed || 0) - (a.lastAccessed || 0))[0] || await api(ctx).tabs.create({url: LOGIN, active: false});
  await api(ctx).storage.session.set({portalId: target.id});
  // A fresh session skips login, so focus cannot be left to the login path.
  await focusTab(target.id, ctx);
  return target;
}
/** Use extension credentials exclusively, notify form handlers, and allow synchronization
 * before submission. A completed non-error same-origin redirect away from logon verifies success. */
async function login(tabId, ctx) {
  const environment=environmentOf(ctx),LOGIN=environment.login;
  ctx.status('Checking DMV login');
  const current = await api(ctx).tabs.get(tabId);
  // Reuse the login page, but never use its existing fields as credentials.
  if (!samePage(current.url, LOGIN) && !samePage(current.pendingUrl, LOGIN)) await navigateTab(tabId, LOGIN, ctx, 'opening the DMV login page');
  await focusTab(tabId, ctx);
  await until(async () => {
    const t = await api(ctx).tabs.get(tabId); if (t.status !== 'complete' || t.pendingUrl) return false;
    if (loginSucceeded(t.url,environment)) return true;
    let form;
    try { form = await evaluate(tabId, 'state', {selectors: [USER, PASS] }, ctx); }
    catch { ctx.run?.check(); return false; }
    await checkPageErrors(form, [], ctx);
    return form.presentSelectors.every(Boolean);
  }, 'the login form', 60000, ctx);
  if (samePage((await api(ctx).tabs.get(tabId)).url, LOGIN)) {
    const saved = await ctx.credentials(tabId);
    ctx.run?.check();
    if (!saved) throw new Error('Login cancelled.');
    const credentials = {user: String(saved.user || '').trim(), password: String(saved.password || '')};
    if (!credentials.user || !credentials.password) throw new Error('User ID and password are required.');
    if (loginSucceeded((await api(ctx).tabs.get(tabId)).url,environment)) return;
    await focusTab(tabId, ctx);
    const fields = {selectors: [USER, PASS], credentials, button: '#ContentPlaceHolder1_loginButton'};
    await evaluate(tabId, 'extensionLogin', fields, ctx);
    // Allow form handlers to synchronize after extension autofill.
    await delay(1000, ctx);
    const destination = await api(ctx).tabs.get(tabId);
    if (loginSucceeded(destination.url,environment) && destination.status === 'complete') return;
    await delay(100, ctx);
    // A manual/automatic sign-in can begin during the delay. Wait for that
    // navigation to finish instead of clicking into its departing document.
    await until(async()=>{const tab=await api(ctx).tabs.get(tabId);return tab.status==='complete'&&!tab.pendingUrl;},'the login navigation to finish',30000,ctx);
    if(loginSucceeded((await api(ctx).tabs.get(tabId)).url,environment))return;
    await focusTab(tabId, ctx);
    // Reassert extension values and click in one page operation, preventing a
    // late browser autofill from selecting a different account for submission.
    try { await evaluate(tabId, 'extensionLogin', {...fields, submit: true}, ctx); }
    catch (error) {
      // A successful form post may unload the document before the script's
      // response arrives. Verify the destination instead of reporting failure.
      if (!/frame.*removed|context.*invalidated|document.*unloaded/i.test(error.message)) throw error;
    }
    await until(async () => {
      const t = await api(ctx).tabs.get(tabId);
      if (t.status !== 'complete') return false;
      if (loginSucceeded(t.url,environment)) return true;
      const s = await state(tabId, undefined, ctx);
      await checkPageErrors(s, [], ctx);
      if (!samePage(t.url, LOGIN)) throw new Error('The website requires an additional login step or password update. Complete it in the browser, then run the command again.');
      return false;
    }, 'a successful redirect away from the login page on the SCDMV site', 30000, ctx);
  }
  // A completed non-error same-origin redirect away from logon.aspx verifies login.
}
/** Use the ten-minute activity hint, with login redirects checked again by search(). */
async function ensureSession(tabId, ctx) {
  const environment=environmentOf(ctx),LOGIN=environment.login;
  const {lastQuery = 0} = await api(ctx).storage.session.get('lastQuery');
  const recent = Date.now() - lastQuery < 600000;
  if (ctx.queryTask) {
    // A new live tab can share the browser's DMV session. Practice login is tab-local.
    if (recent && !environment.demo) return true;
    await ctx.queryTask.open(LOGIN);
    await login(tabId, ctx);
    return false;
  }
  const t = await api(ctx).tabs.get(tabId);
  const reused = recent && !samePage(t.url, LOGIN);
  if (!reused) await login(tabId, ctx);
  return reused;
}
/** Recover unexpected first-page navigation, with logoff for stale transaction menus. Never retry a
 * submitted transaction: the broken-session redirect happens before any form fill. */
async function initialSearchPage(tabId, url, reusedSession, ctx) {
  const environment=environmentOf(ctx),LOGIN=environment.login,TRANSACTIONS=memberPage(environment,'Transactions/TransactionList.aspx');
  // Wait for the completed redirect destination, not just the originally requested URL.
  const load = async () => {
    await navigateTab(tabId, url, ctx, 'opening the DMV search form');
    return until(async () => {
      const tab = await api(ctx).tabs.get(tabId);
      return tab.status === 'complete' && !tab.pendingUrl && tab;
    }, 'the search form', 60000, ctx);
  };
  // In a fresh hidden tab, serialize the first GET with blank-tab startup.
  let page = reusedSession && ctx.queryTask ? await ctx.queryTask.open(url) : await load();
  const staleMenu = reusedSession && samePage(page.url, TRANSACTIONS);
  const unexpected = !samePage(page.url, url) && !samePage(page.url, LOGIN) && !samePage(page.url, TRANSACTIONS);
  if (staleMenu || unexpected) {
    ctx.status(staleMenu ? 'Recovering DMV session: logging off and signing in' : 'Unexpected DMV page: returning to login');
    // A failed/cancelled recovery must not leave the old ten-minute hint valid.
    await api(ctx).storage.session.set({lastQuery: 0});
    if (staleMenu) {
      await focusTab(tabId, ctx);
      await click(tabId, LOGOFF, ctx);
      await until(async () => {
        const tab = await api(ctx).tabs.get(tabId);
        return tab.status === 'complete' && !samePage(tab.url, TRANSACTIONS);
      }, 'DMV log off to finish', 30000, ctx);
    }
    await login(tabId, ctx);
    page = await load();
    await checkPageErrors(await state(tabId, undefined, ctx), [], ctx);
    if (samePage(page.url, TRANSACTIONS)) throw new Error('The DMV returned to the transaction list again after signing in. Please check the website and try again.');
    if (!samePage(page.url, url)) throw new Error('The DMV returned to an unexpected page again after signing in. Please check the website and try again.');
  }
  return page;
}
// Each transaction selects its portal path, query option, and identifier input.
const SEARCHES = {
  plate: ['VehRec', '', '#ContentPlaceHolder1_txtPlateNbr'],
  license: ['DrvRec', '?opt=CP', '#ContentPlaceHolder1_dlNumberTextBox'],
  customer: ['DrvRec', '?opt=CP', '#ContentPlaceHolder1_idNumberTextBox'],
  address: ['DrvSameRes', '', '#ContentPlaceHolder1_txtDLNumber']
};
/** Run a plate/license/customer/address transaction using the shared Page1/Page2 flow. */
export async function search(kind, value, ctx) {
  const environment=environmentOf(ctx),LOGIN=environment.login;
  const tab = await portalTab(ctx); ctx.tabId = tab.id;
  const reusedSession = await ensureSession(tab.id, ctx);
  const [path, query, selector] = SEARCHES[kind];
  const page=name=>memberPage(environment,`Transactions/${path}/${name}.aspx`);
  ctx.status(`Submitting ${kind} search`);
  const firstPage = await initialSearchPage(tab.id, page('Page1')+query, reusedSession, ctx);
  // Sessions can expire early; do not rely solely on the ten-minute clock.
  if (samePage(firstPage.url, LOGIN)) {
    if (reusedSession && ctx.queryTask) await api(ctx).storage.session.set({lastQuery: 0});
    await login(tab.id, ctx); await navigate(tab.id, page('Page1')+query, ctx);
  }
  await ready(tab.id, selector, ctx, page('Page1'));
  if (kind === 'plate') {
    await click(tab.id, '#ContentPlaceHolder1_rblReportType_0', ctx);
    await delay(500, ctx); await ready(tab.id, selector, ctx, page('Page1'));
  }
  await ctx.beforeSubmit?.();
  await evaluate(tab.id, 'fill', {selector, value}, ctx);
  await ctx.beforeSubmit?.();
  await click(tab.id, '#btnFooterNavNext', ctx);
  await until(async () => {
    const t = await api(ctx).tabs.get(tab.id);
    if (t.status !== 'complete') return false;
    const s = await state(tab.id, undefined, ctx);
    await checkPageErrors(s, [page('Page1'), page('Page2')], ctx);
    if (samePage(t.url, LOGIN)) throw new Error('The DMV session expired during the search. Please run it again.');
    return samePage(t.url, page('Page2'));
  }, 'search results', 60000, ctx);
  await ready(tab.id, '#downloadButton', ctx, page('Page2'));
  const watcher = await (ctx.watchResults || watchResults)(tab.id, ctx);
  let result;
  try {
    await watcher.arm();
    await click(tab.id, '#downloadButton', ctx);
    result = await until(async () => {
      const found = await watcher.find();
      if (found && !found.errorPage) return found;
      // Download can fail in this tab or in its new/reused results window.
      const current = found?.tab || await api(ctx).tabs.get(tab.id);
      if (current.status !== 'complete' || isPdf(current.url,environment)) return false;
      if (found) { ctx.tabId = current.id; await focusTab(current.id, ctx); }
      await checkPageErrors(await state(current.id, undefined, ctx), [page('Page1'), page('Page2')], ctx);
      if (samePage(current.url, LOGIN)) throw new Error('The DMV session expired while opening the report. Please run it again.');
      return false;
    }, 'the PDF results tab', 60000, ctx);
  } finally { watcher.dispose(); }
  const readyResult = {tabId: result.tab.id, portalId: tab.id, sourceUrl: result.sourceUrl, reused: result.reused, startedAt: result.startedAt};
  await api(ctx).storage.session.set({lastQuery: Date.now()});
  if (ctx.resultReady) await ctx.resultReady(readyResult);
  await focusTab(result.tab.id, ctx);
  ctx.status('Results ready');
  return readyResult;
}
const SC_NAME = '#home input[ng-model="searchData.violatorLastName"]';
const SC_DOB = '#home input[ng-model="searchData.violatorBirthDate"]';
const SC_SEARCH = '#home button[ng-click="searchCitation()"]';
/** Follow the portal handoff, retain the declared DMV-origin boundary, and wait
 * for the real form. Notify both fields after filling before clicking Search. */
export async function scutties(identity, ctx) {
  const environment=environmentOf(ctx);
  const tab = await portalTab(ctx); ctx.tabId = tab.id;
  await ensureSession(tab.id, ctx);
  await api(ctx).tabs.update(tab.id, {url: memberPage(environment,'Transactions/TransactionList.aspx')});
  await ready(tab.id, `a[href="${environment.demo?new URL(memberPage(environment,'Transactions/SCUTTIES/SCUTTIES.aspx')).pathname:'/SCTRNS/Member/Transactions/SCUTTIES/SCUTTIES.aspx'}"]`, ctx);
  const previous = new Set((await api(ctx).tabs.query({})).map(t => t.id));
  await click(tab.id, `a[href="${environment.demo?new URL(memberPage(environment,'Transactions/SCUTTIES/SCUTTIES.aspx')).pathname:'/SCTRNS/Member/Transactions/SCUTTIES/SCUTTIES.aspx'}"]`, ctx);
  ctx.status('Waiting for SCUTTIES sign-in and search form');
  let destination, focusedDestination = tab.id;
  await until(async () => {
    const tabs = await api(ctx).tabs.query({});
    const children = tabs.filter(t => !previous.has(t.id) && t.openerTabId === tab.id);
    const candidates = [...children, await api(ctx).tabs.get(tab.id)];
    for (const t of candidates) {
      if (t.id === candidates[0].id && t.id !== focusedDestination) {
        await focusTab(t.id, ctx); focusedDestination = t.id;
      }
      if (t.status !== 'complete' || !['http:','https:','chrome-extension:'].includes(new URL(t.url||'about:blank').protocol)) continue;
      ctx.tabId = t.id;
      // The transaction link establishes the session; automation stays inside the captured environment.
      if (!sameAuthority(new URL(t.url),new URL(environment.root))) throw new Error('SCUTTIES opened a site outside the permitted DMV origin. Complete any external sign-in manually and return to the DMV site before trying again.');
      const s = await state(t.id, SC_NAME, ctx);
      await checkPageErrors(s, [], ctx);
      if (s.present) { destination = t; return true; }
    }
    return false;
  }, 'the SCUTTIES search inputs (complete any interactive login in the browser)', 180000, ctx);
  ctx.tabId = destination.id;
  await focusTab(destination.id, ctx);
  await ctx.beforeSubmit?.();
  await evaluate(destination.id, 'fill', {selector: SC_NAME, value: identity.lastName}, ctx);
  await evaluate(destination.id, 'fill', {selector: SC_DOB, value: identity.dob}, ctx);
  // Notify both controls after both values exist, so delegated handlers can
  // update the complete search model instead of observing a partial form.
  await evaluate(destination.id, 'notifyInputs', {selectors: [SC_NAME, SC_DOB]}, ctx);
  await delay(100, ctx);
  await until(async () => {
    const form = await state(destination.id, SC_SEARCH, ctx);
    await checkPageErrors(form, [], ctx);
    return form.present && form.enabled;
  }, 'SCUTTIES to enable its Search button', 10000, ctx);
  await ctx.beforeSubmit?.();
  await click(destination.id, SC_SEARCH, ctx);
  await delay(900, ctx);
  // No stable SCUTTIES result selector is configured; expose the response for user review.
  const s = await state(destination.id, undefined, ctx);
  await checkPageErrors(s, [], ctx);
  await api(ctx).storage.session.set({lastQuery: Date.now()});
  await focusTab(destination.id, ctx);
}
