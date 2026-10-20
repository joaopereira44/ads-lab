// Ad Library without Apify: open the search in a real Chrome, scroll, and keep the ads the page itself
// received from /api/graphql/. Each ad is the same node the Apify actor returns, so normalizeAd reads it.
// No login and no challenge solving: if Meta does not serve the page to this browser, it stops and says so.
import {launch,findChrome} from './browser.mjs';

const delay=ms=>new Promise(r=>setTimeout(r,ms));

// Same defaults the Apify run used: impressions ranking, every country, active or all.
export function libraryUrl(raw,status='active'){
 const u=new URL(raw);const p=u.searchParams;
 p.set('active_status',status==='all'?'all':'active');
 if(!p.get('country'))p.set('country','ALL');
 if(!p.get('ad_type'))p.set('ad_type','all');
 if(!p.get('media_type'))p.set('media_type','all');
 if(!p.get('sort_data[mode]')){p.set('sort_data[mode]','total_impressions');p.set('sort_data[direction]','desc');}
 return u.href;
}

// A GraphQL body can hold several JSON documents, one per line.
export function adsFromGraphql(text){
 const ads=[];let more=null;
 for(const line of text.split('\n')){
  let doc;try{doc=JSON.parse(line);}catch{continue;}
  const conn=doc?.data?.ad_library_main?.search_results_connection;if(!conn)continue;
  for(const edge of conn.edges||[])for(const ad of edge?.node?.collated_results||[])ads.push(ad);
  if(conn.page_info)more=conn.page_info.has_next_page!==false;
 }
 return {ads,more};
}

// The first page of results ships inside the HTML, in the page's JSON script tags.
export function adsFromHtml(html){
 const ads=[];let more=null;
 const walk=(v,depth=0)=>{if(!v||typeof v!=='object'||depth>60)return;
  if(v.search_results_connection?.edges){const r=adsFromGraphql(JSON.stringify({data:{ad_library_main:v}}));ads.push(...r.ads);if(r.more!==null)more=r.more;return;}
  for(const k in v)walk(v[k],depth+1);};
 for(const m of html.matchAll(/<script type="application\/json"[^>]*>([\s\S]*?)<\/script>/g)){if(!m[1].includes('search_results_connection'))continue;try{walk(JSON.parse(m[1]));}catch{}}
 return {ads,more};
}

export async function collectAds(url,{limit=300,status='active',headless=true,scrollMs=2500,idleScrolls=4,log=()=>{},chrome}={}){
 const path=chrome||await findChrome();if(!path)throw new Error('Chrome ou Edge nao encontrado; defina CHROME_PATH');
 const target=libraryUrl(url,status);const b=await launch(path,{headless});
 try{
  const {targetId}=await b.send('Target.createTarget',{url:'about:blank'});
  const {sessionId:s}=await b.send('Target.attachToTarget',{targetId,flatten:true});
  for(const m of ['Network.enable','Page.enable','Runtime.enable'])await b.send(m,{},s);
  await b.send('Emulation.setDeviceMetricsOverride',{width:1280,height:900,deviceScaleFactor:1,mobile:false},s);
  const graphql=new Set(),rows=[],seen=new Set();let more=true,blocked=false,reading=Promise.resolve(),doc=null;
  const keep=r=>{for(const ad of r.ads){if(!ad?.ad_archive_id||seen.has(ad.ad_archive_id))continue;seen.add(ad.ad_archive_id);rows.push({...ad,position:rows.length+1,url});}if(r.more!==null)more=r.more;};
  b.on(msg=>{const p=msg.params||{};if(msg.sessionId!==s)return;
   if(msg.method==='Network.responseReceived'){
    // Meta first answers 403 with a script that reloads the page; a normal browser runs it and gets the 200.
    if(p.type==='Document'){blocked=p.response.status===403;doc=p.requestId;}
    if(p.response.url.includes('/api/graphql/'))graphql.add(p.requestId);
   }
   else if(msg.method==='Network.loadingFinished'&&graphql.has(p.requestId)){graphql.delete(p.requestId);
    reading=reading.then(async()=>{let body;try{body=await b.send('Network.getResponseBody',{requestId:p.requestId},s);}catch{return;}
     keep(adsFromGraphql(body.base64Encoded?Buffer.from(body.body,'base64').toString('utf8'):body.body));});}
  });
  const loaded=new Promise(r=>b.on(m=>{if(m.method==='Page.loadEventFired'&&m.sessionId===s)r();}));
  await b.send('Page.navigate',{url:target},s);await Promise.race([loaded,delay(30000)]);await delay(4000);
  // HTML first, so the ranking starts at the top; GraphQL pages read meanwhile are queued behind it.
  const html=await b.send('Network.getResponseBody',{requestId:doc},s).catch(()=>null);
  const first=[...rows];rows.length=0;seen.clear();if(html)keep(adsFromHtml(html.body));keep({ads:first,more:null});
  await reading;
  let idle=0,last=-1;
  while(rows.length<limit&&more&&idle<idleScrolls){
   await b.send('Runtime.evaluate',{expression:'window.scrollTo(0,document.body.scrollHeight)'},s);
   await delay(scrollMs);await reading;
   idle=rows.length===last?idle+1:0;last=rows.length;
   log(`${rows.length} anuncios lidos`);
  }
  if(!rows.length){
   const text=(await b.send('Runtime.evaluate',{expression:'document.body?document.body.innerText.slice(0,300):""',returnByValue:true},s)).result.value||'';
   if(blocked||!text.trim())throw new Error('A Meta nao entregou a Ad Library a este navegador (desafio anti-robo). Rode com --visivel ou tente mais tarde.');
   if(/login|entrar|log in/i.test(text)&&!/ad library|biblioteca de an/i.test(text))throw new Error('A Ad Library pediu login. A coleta nao entra em conta: abra a busca sem login ou use a Apify.');
  }
  return rows.slice(0,limit);
 }finally{await b.close();}
}
