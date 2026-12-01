import {test} from 'node:test';
import assert from 'node:assert/strict';
import {backgroundSearch,backgroundMethod,resultWindow} from '../extension/background-search.js';
import {SearchRun} from '../extension/run.js';
import {LOGIN,MEMBER,PDF_URL} from '../extension/core.js';

const SEARCH_FORM=MEMBER+'Transactions/DrvRec/Page1.aspx?opt=CP';
const TRANSACTIONS=MEMBER+'Transactions/TransactionList.aspx';

function fixture({failure=false,moved=false,ignoredCreation=false,minimizeFails=false,manualRestore=false,blankLoading=false,delayedLogin=false,rejectLogin=0,lastQuery=0,delayedForm=false,firstFormRedirect}={}) {
  const calls=[],run=new SearchRun(),tabs=new Map([[1,{id:1,windowId:1}]]);
  let tab={id:9,windowId:2,url:'about:blank',status:'complete'},armed=false,submitted=0;
  let helperState=ignoredCreation?'normal':'minimized',mainState='minimized';
  let pendingReads=0,loginAttempts=0;
  if(blankLoading){tab.url='';tab.pendingUrl='about:blank';tab.status='loading';}
  tabs.set(9,tab);
  const operation=(op,args)=>{
    calls.push(op);
    if(op==='state')return {url:tab.url,present:true,enabled:true,presentSelectors:args.selectors?.map(()=>true)||[],errors:[]};
    if(op==='extensionLogin'&&args.submit)tab.url=MEMBER+'Disclaimer.aspx';
    if(op==='click'&&tab.url===TRANSACTIONS){calls.push('logoff');tab.url=LOGIN;}
    if(op==='click'&&args.selector==='#btnFooterNavNext'){submitted++;tab.url=tab.url.replace('Page1','Page2');}
    if(op==='startBackgroundReport')armed=true;
    if(op==='backgroundReport')return failure?{error:'Unsupported report flow; no retry.'}:{url:PDF_URL};
    if(op==='click'&&args.selector==='#downloadButton')assert.equal(armed,true);
    if(op==='fetchPdf'){assert.equal(args.url,PDF_URL);return 'JVBERi1zeW50aGV0aWM=';}
    if(op==='fill')calls.push(['fill',args.selector,args.value]);
    return true;
  };
  const api={
    storage:{session:{get:async()=>({lastQuery}),set:async values=>{if('lastQuery' in values)lastQuery=values.lastQuery;}}},
    tabs:{get:async id=>{
      if(id===9&&tab.pendingUrl&&++pendingReads===5){tab.url=tab.pendingUrl;delete tab.pendingUrl;tab.status='complete';}
      if(id===9&&moved&&calls.includes('fetchPdf'))return {...tab,windowId:3};return tabs.has(id)?{...tabs.get(id)}:undefined;
    },
      update:async(id,changes)=>{
        calls.push(['navigate',id,changes]);
        if(id===9) {
          assert.equal(changes.active,undefined);
          if(changes.url===LOGIN){
            loginAttempts++;
            if(tab.pendingUrl||loginAttempts<=rejectLogin)throw new Error('Navigation rejected.');
            if(delayedLogin){tab.pendingUrl=LOGIN;tab.status='loading';pendingReads=0;return {...tab};}
          }
          if(changes.url===SEARCH_FORM){
            const destination=firstFormRedirect||SEARCH_FORM;
            firstFormRedirect=undefined;
            if(delayedForm){tab.pendingUrl=destination;tab.status='loading';pendingReads=0;return {...tab};}
            tab.url=destination;return {...tab};
          }
        } else {assert.equal(id,20);assert.ok(calls.some(call=>call[0]==='ready'));}
        Object.assign(tabs.get(id),changes);if(id===9&&manualRestore&&changes.url===LOGIN)helperState='normal';return {...tabs.get(id)};
      },
      remove:async id=>{calls.push(['remove',id]);tabs.delete(id);},query:async()=>[...tabs.values()]},
    windows:{get:async id=>{calls.push(['get-window',id]);return {id,type:'normal',state:id===2?helperState:mainState};},getAll:async()=>[{id:1,type:'normal'}],
      create:async options=>{calls.push(['window',options]);return {id:2,tabs:[tab]};},
      update:async(id,changes)=>{
        if(id===1) {
          assert.ok(calls.some(call=>call[0]==='ready'),'Only reveal completed results');
          assert.ok(calls.some(call=>call[0]==='remove'&&call[1]===9),'Clean helper before revealing results');
          assert.deepEqual(changes,changes.state?{state:'normal'}:{focused:true});
          if(changes.state)mainState=changes.state;
          calls.push(['reveal-result',id,changes]);return {id,state:mainState};
        }
        assert.equal(id,2,'Only the owned helper may be initialized');
        assert.equal(tab.url,'about:blank','Minimize only before DMV navigation');
        assert.deepEqual(changes,{state:'minimized',focused:false});
        calls.push(['initialize-window',id,changes]);if(!minimizeFails)helperState='minimized';
        return {id,state:helperState};
      }},
    scripting:{executeScript:async({args:[op,args]})=>[{result:operation(op,args)}]}
  };
  globalThis.chrome=api;
  const ctx={run,status:()=>{},credentials:async()=>({user:'fixture',password:'fixture'}),beforeSubmit:async()=>calls.push('authorize'),resultReady:async result=>calls.push(['ready',result.tabId])};
  const options={api,sourceId:1,
    publish:async data=>{calls.push(['publish',data]);tabs.set(20,{id:20,windowId:1,active:false,url:PDF_URL});return {...data.report,tabId:20};}};
  return {calls,ctx,options,api,get submitted(){return submitted;},get helperState(){return helperState;}};
}

test('background queries include same-address but exclude SCUTTIES and local commands',()=>{
  const prefs={alertsEnabled:true,backgroundStatusSearch:true};
  for(const kind of ['plate','license','customer','address'])assert.equal(backgroundMethod(kind,prefs),'window');
  for(const kind of ['scutties','barcode','help'])assert.equal(backgroundMethod(kind,prefs),null);
  assert.equal(backgroundMethod('license',{...prefs,alertsEnabled:false}),null);
  assert.equal(backgroundMethod('license',{...prefs,backgroundStatusSearch:false}),null);
  // A stale saved method can never enable the removed iframe transport.
  assert.equal(backgroundMethod('license',{...prefs,backgroundSearchMethod:'offscreen'}),'window');
});
test('query submits once, checks blacklist, captures bytes and publishes without window focus',async()=>{
  const f=fixture();
  const result=await backgroundSearch('license','12345678',f.ctx,f.options);
  assert.equal(result.tabId,20);assert.equal(f.submitted,1);
  assert.equal(f.calls.filter(call=>call==='authorize').length,2);
  const publish=f.calls.find(call=>call[0]==='publish')[1];
  assert.equal(publish.bytes,'JVBERi1zeW50aGV0aWM=');assert.equal(publish.windowId,1);
  assert.ok(f.calls.indexOf('fetchPdf')<f.calls.findIndex(call=>call[0]==='publish'));
  const options=f.calls.find(call=>call[0]==='window')[1];
  assert.equal(options.focused,false);assert.equal(options.state,'minimized');
  assert.equal(options.type,'normal');assert.equal(options.url,'about:blank');
  assert.equal(options.width,undefined);assert.equal(options.height,undefined);
  assert.equal(f.calls.some(call=>call[0]==='initialize-window'),false);
  assert.ok(f.calls.findIndex(call=>call[0]==='get-window'&&call[1]===2)<f.calls.findIndex(call=>call[0]==='navigate'));
  assert.deepEqual(f.calls.filter(call=>call[0]==='remove'),[['remove',9]]);
  assert.equal(f.calls.some(call=>call[0]==='reveal-result'),false);
});
test('same-address navigates hidden, then reveals only its completed immutable report',async()=>{
  const f=fixture();await backgroundSearch('address','12345678',f.ctx,f.options);
  assert.equal(f.submitted,1);
  assert.deepEqual(f.calls.find(call=>call[0]==='fill'),['fill','#ContentPlaceHolder1_txtDLNumber','12345678']);
  assert.ok(f.calls.some(call=>call[0]==='navigate'&&call[2].url?.includes('/DrvSameRes/Page1.aspx')));
  const ready=f.calls.findIndex(call=>call[0]==='ready');
  assert.ok(f.calls.indexOf('fetchPdf')<ready);
  const activate=f.calls.findIndex(call=>call[0]==='navigate'&&call[1]===20);
  assert.ok(activate>ready);assert.deepEqual(f.calls[activate][2],{active:true});
  assert.deepEqual(f.calls.filter(call=>call[0]==='reveal-result'),[['reveal-result',1,{state:'normal'}],['reveal-result',1,{focused:true}]]);
});
test('replacement after same-address history commit prevents stale result focus',async()=>{
  const f=fixture();f.ctx.resultReady=async()=>f.ctx.run.cancel();
  await assert.rejects(backgroundSearch('address','12345678',f.ctx,f.options),{name:'AbortError'});
  assert.equal(f.calls.some(call=>call[0]==='navigate'&&call[1]===20),false);
  assert.equal(f.calls.some(call=>call[0]==='reveal-result'),false);
});
test('ignored minimized creation is corrected once before opening any DMV page',async()=>{
  const f=fixture({ignoredCreation:true});await backgroundSearch('license','12345678',f.ctx,f.options);
  const updates=f.calls.filter(call=>call[0]==='initialize-window');assert.equal(updates.length,1);
  assert.equal(updates[0][1],2);
  const correction=f.calls.indexOf(updates[0]),navigation=f.calls.findIndex(call=>call[0]==='navigate');
  assert.ok(correction<navigation);assert.equal(f.submitted,1);
  assert.equal(f.calls.filter(call=>call[0]==='get-window'&&call[1]===2).length,2);
});
test('failed minimization stops before DMV navigation and closes the owned blank tab',async()=>{
  const f=fixture({ignoredCreation:true,minimizeFails:true});
  await assert.rejects(backgroundSearch('license','12345678',f.ctx,f.options),/No DMV page was opened/);
  assert.equal(f.calls.some(call=>call[0]==='navigate'),false);assert.equal(f.submitted,0);
  assert.deepEqual(f.calls.filter(call=>call[0]==='remove'),[['remove',9]]);
  assert.equal(f.calls.some(call=>call[0]==='publish'),false);
});
test('manually restoring the helper during navigation never triggers another minimize',async()=>{
  const f=fixture({ignoredCreation:true,manualRestore:true});await backgroundSearch('license','12345678',f.ctx,f.options);
  assert.equal(f.helperState,'normal');assert.equal(f.submitted,1);
  assert.equal(f.calls.filter(call=>call[0]==='initialize-window').length,1);
});
test('Stop while initial minimization is pending prevents any DMV page from opening',async()=>{
  const f=fixture({ignoredCreation:true}),gate=Promise.withResolvers(),started=Promise.withResolvers();
  f.api.windows.update=async()=>{started.resolve();return gate.promise;};
  const task=backgroundSearch('license','12345678',f.ctx,f.options);
  await started.promise;f.ctx.run.cancel();await assert.rejects(task,{name:'AbortError'});
  gate.resolve({id:2,state:'minimized'});
  assert.equal(f.calls.some(call=>call[0]==='navigate'),false);assert.equal(f.submitted,0);
  assert.deepEqual(f.calls.filter(call=>call[0]==='remove'),[['remove',9]]);
});
test('query failures never resubmit the transaction',async()=>{
  const f=fixture({failure:true});
  await assert.rejects(backgroundSearch('customer','12345678',f.ctx,f.options),/no retry/);
  assert.equal(f.submitted,1);assert.equal(f.calls.some(call=>call[0]==='publish'),false);
});
test('helper cleanup leaves a user-moved tab in its new window',async()=>{
  const f=fixture({moved:true});await backgroundSearch('customer','12345678',f.ctx,f.options);
  assert.equal(f.calls.some(call=>call[0]==='remove'),false);
});
test('cancellation while window creation is pending removes the late owned tab without navigation',async()=>{
  const f=fixture(),created=Promise.withResolvers();
  f.api.windows.create=()=>created.promise;
  const task=backgroundSearch('customer','12345678',f.ctx,f.options);
  await new Promise(resolve=>setTimeout(resolve,10));f.ctx.run.cancel();
  await assert.rejects(task,{name:'AbortError'});
  created.resolve({id:2,tabs:[{id:9}]});await new Promise(resolve=>setTimeout(resolve,10));
  assert.deepEqual(f.calls.filter(call=>call[0]==='remove'),[['remove',9]]);assert.equal(f.submitted,0);
});
test('background destination never creates/focuses a normal window',async()=>{
  const f=fixture();f.api.windows.getAll=async()=>[];
  await assert.rejects(resultWindow(f.api,null),/normal browser window/);
});

test('a warm background search waits for the search form directly without opening login',async()=>{
  const f=fixture({lastQuery:Date.now(),blankLoading:true,delayedForm:true});
  f.ctx.credentials=async()=>assert.fail('A live session should not need credentials');
  await backgroundSearch('customer','12345678',f.ctx,f.options);
  assert.deepEqual(f.calls.filter(call=>call[0]==='navigate'),[['navigate',9,{url:SEARCH_FORM}]]);
  assert.equal(f.calls.includes('extensionLogin'),false);
  assert.equal(f.calls.filter(call=>call==='authorize').length,2);
  assert.equal(f.submitted,1);
  assert.equal(f.calls.some(call=>call[0]==='reveal-result'),false);
});
test('an expired warm session signs in before submitting the background search once',async()=>{
  for(const redirect of [LOGIN,TRANSACTIONS]){
    const f=fixture({lastQuery:Date.now(),firstFormRedirect:redirect});
    await backgroundSearch('customer','12345678',f.ctx,f.options);
    assert.deepEqual(f.calls.filter(call=>call[0]==='navigate').map(call=>call[2].url),[SEARCH_FORM,SEARCH_FORM]);
    assert.equal(f.calls.filter(call=>call==='logoff').length,redirect===TRANSACTIONS?1:0);
    assert.equal(f.calls.filter(call=>call==='extensionLogin').length,2);
    assert.ok(f.calls.lastIndexOf('extensionLogin')<f.calls.findIndex(call=>call[0]==='fill'));
    assert.equal(f.submitted,1);
  }
});
test('a rejected initial search form GET can recover while the helper is still blank',async()=>{
  const f=fixture({lastQuery:Date.now()}),update=f.api.tabs.update;
  let attempts=0;
  f.api.tabs.update=async(id,changes)=>{
    if(changes.url===SEARCH_FORM&&++attempts===1)throw new Error('Navigation rejected.');
    return update(id,changes);
  };
  await backgroundSearch('customer','12345678',f.ctx,f.options);
  assert.equal(attempts,2);
  assert.equal(f.calls.includes('extensionLogin'),false);
  assert.equal(f.submitted,1);
});
test('background startup waits for blank creation and one committed login navigation before shared login',async()=>{
  const f=fixture({blankLoading:true,delayedLogin:true,lastQuery:Date.now()-600001});
  await backgroundSearch('customer','12345678',f.ctx,f.options);
  assert.equal(f.calls.filter(call=>call[0]==='navigate'&&call[2].url===LOGIN).length,1);
  assert.equal(f.submitted,1);assert.equal(f.calls.some(call=>call[0]==='reveal-result'),false);
});
test('an uncommitted login URL never triggers a duplicate navigation from shared login',async()=>{
  const f=fixture({delayedLogin:true});await backgroundSearch('license','12345678',f.ctx,f.options);
  assert.equal(f.calls.filter(call=>call[0]==='navigate'&&call[2].url===LOGIN).length,1);
  assert.equal(f.submitted,1);
});
test('a rejected initial login navigation retries once only while the owned helper remains blank',async()=>{
  const f=fixture({rejectLogin:1});await backgroundSearch('customer','12345678',f.ctx,f.options);
  assert.equal(f.calls.filter(call=>call[0]==='navigate'&&call[2].url===LOGIN).length,2);
  assert.equal(f.submitted,1);assert.deepEqual(f.calls.filter(call=>call[0]==='remove'),[['remove',9]]);
});
test('persistent startup navigation rejection identifies the stage and stops before submission',async()=>{
  const f=fixture({rejectLogin:Infinity});
  await assert.rejects(backgroundSearch('customer','12345678',f.ctx,f.options),/hidden query.*login|login.*hidden query/i);
  assert.equal(f.calls.filter(call=>call[0]==='navigate'&&call[2].url===LOGIN).length,2);
  assert.equal(f.submitted,0);assert.equal(f.calls.some(call=>call[0]==='publish'),false);
  assert.deepEqual(f.calls.filter(call=>call[0]==='remove'),[['remove',9]]);
});
test('a rejection with login already pending waits for that navigation rather than retrying it',async()=>{
  const f=fixture({delayedLogin:true}),update=f.api.tabs.update;
  f.api.tabs.update=async(id,changes)=>{const tab=await update(id,changes);if(changes.url===LOGIN)throw new Error('Navigation rejected.');return tab;};
  await backgroundSearch('license','12345678',f.ctx,f.options);
  assert.equal(f.calls.filter(call=>call[0]==='navigate'&&call[2].url===LOGIN).length,1);assert.equal(f.submitted,1);
});
test('Stop during initial blank loading closes only the owned helper without navigating',async()=>{
  const f=fixture({blankLoading:true}),get=f.api.tabs.get,waiting=Promise.withResolvers();
  f.api.tabs.get=async id=>{const tab=await get(id);if(id===9){waiting.resolve();f.ctx.run.cancel();}return tab;};
  const task=backgroundSearch('license','12345678',f.ctx,f.options);await waiting.promise;
  await assert.rejects(task,{name:'AbortError'});
  assert.equal(f.calls.some(call=>call[0]==='navigate'),false);assert.equal(f.submitted,0);
  assert.deepEqual(f.calls.filter(call=>call[0]==='remove'),[['remove',9]]);
});
test('manual navigation after an initial rejection is preserved without another load or submission',async()=>{
  const f=fixture({rejectLogin:1}),update=f.api.tabs.update,get=f.api.tabs.get;
  let userNavigation=false;
  f.api.tabs.update=async(id,changes)=>{try{return await update(id,changes);}catch(error){userNavigation=true;throw error;}};
  f.api.tabs.get=async id=>{const tab=await get(id);return id===9&&userNavigation?{...tab,url:'https://example.test/manual',status:'complete'}:tab;};
  await assert.rejects(backgroundSearch('license','12345678',f.ctx,f.options),/navigated elsewhere/);
  assert.equal(f.calls.filter(call=>call[0]==='navigate').length,1);assert.equal(f.submitted,0);
  assert.equal(f.calls.some(call=>call[0]==='remove'),false);
});
test('search-form navigation rejection is contextual and never retries the form or submits',async()=>{
  const f=fixture(),update=f.api.tabs.update;
  f.api.tabs.update=async(id,changes)=>{if(changes.url?.includes('/Page1.aspx')){f.calls.push(['rejected-form']);throw new Error('Navigation rejected.');}return update(id,changes);};
  await assert.rejects(backgroundSearch('license','12345678',f.ctx,f.options),/opening the DMV search form/);
  assert.equal(f.calls.filter(call=>call[0]==='rejected-form').length,1);assert.equal(f.submitted,0);
  assert.equal(f.calls.some(call=>call[0]==='publish'),false);
});
