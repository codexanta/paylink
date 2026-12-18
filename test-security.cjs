const assert=require('node:assert/strict');
const key='pk_test_1234567890abcdef';
const data={paylink:{users:{a:{name:'Sample',pkKey:key,bkashNumber:'01700000000'}},apikeys:{[key]:{userId:'a'}},payments:{}}};
function ref(path){const parts=path.split('/'),last=parts.pop(),obj=parts.reduce((o,k)=>o[k]??={},data);return {once:async()=>({val:()=>structuredClone(obj[last])}),set:async x=>obj[last]=x,orderByChild:()=>({equalTo:v=>({once:async()=>({val:()=>Object.fromEntries(Object.entries(obj[last]||{}).filter(([,p])=>p&&p.userId===v))})})}),transaction:async fn=>{let v=fn(obj[last]??null);if(v!==undefined)obj[last]=v;return {committed:v!==undefined,snapshot:{exists:()=>!!v}}}}}
require.cache[require.resolve('firebase-admin')]={loaded:true,exports:{apps:[{}],database:()=>({ref})}};
process.env.TOKEN_SECRET='t'.repeat(48);
process.env.RATE_LIMIT='off';

/* Phase A — headers, input validation, legacy paths (rate limit off) */
const server=require('./server').listen(0,'127.0.0.1',async()=>{
  let n=0;
  try{
    const base='http://127.0.0.1:'+server.address().port;
    const call=async(path,init)=>{const r=await fetch(base+path,init);n++;return r};

    // Security headers
    let r=await call('/health');
    assert.equal(r.status,200);
    assert.equal(r.headers.get('x-content-type-options'),'nosniff','nosniff header');
    assert.equal(r.headers.get('x-frame-options'),'DENY','xfo header');
    assert.match(r.headers.get('content-security-policy')||'',/frame-ancestors 'none'/,'CSP frame-ancestors');
    assert.ok(r.headers.get('strict-transport-security'),'HSTS header');
    assert.equal(r.headers.get('referrer-policy'),'no-referrer');
    assert.equal(r.headers.get('x-powered-by'),null,'x-powered-by hidden');

    // Input validation
    r=await call('/v1/go?key='+key+'&amount=150&order_id='+'x'.repeat(101));
    assert.equal(r.status,400,'order_id length cap');
    r=await call('/v1/webhook_sms',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({api_key:key,device_id:'d1',sender:'bKash',message:'x'.repeat(3001)})});
    assert.equal(r.status,400,'webhook message length cap');
    r=await call('/checkout/bad!pid');
    assert.equal(r.status,400,'invalid payment_id rejected');

    // Legacy path rewrite — শুধু /api ও /api.php, /apiary নয়
    r=await call('/api.php/health');
    assert.equal(r.status,200,'legacy /api.php/health');
    r=await call('/api/v1/history');
    assert.equal(r.status,401,'legacy /api/v1/history auth');
    r=await call('/apifoo');
    assert.equal(r.status,404,'/apifoo must NOT be rewritten');
    r=await call('/definitely-missing-page');
    assert.equal(r.status,404,'404 page');
    assert.match(await r.text(),/পেজটি পাওয়া যায়নি/,'Express must render the custom 404 page');

    server.close();

    /* Phase B — rate limit active (RATE_LIMIT_MAX=5) */
    delete require.cache[require.resolve('./server')];
    process.env.RATE_LIMIT='';
    process.env.RATE_LIMIT_MAX='5';
    const s2=require('./server').listen(0,'127.0.0.1',async()=>{
      let m=0;
      try{
        const b2='http://127.0.0.1:'+s2.address().port;
        let last;
        for(let i=0;i<6;i++){last=await fetch(b2+'/health');m++}
        assert.equal(last.status,429,'6th request must be rate limited');
        const body=await last.json();
        assert.equal(body.ok,false);
        assert.ok(body.error,'429 JSON error message');
        console.log((n+m)+' security checks passed (headers, validation, legacy paths, rate-limit 429)');
      }catch(e){console.error(e);process.exitCode=1}
      finally{s2.close()}
    });
  }catch(e){console.error(e);process.exitCode=1;server.close()}
});
