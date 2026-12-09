import {createHmac,createHash,timingSafeEqual} from 'node:crypto';
import {OPERATIONS,RESOURCES,EXTRA_RESOURCES} from './resources.mjs';
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const plain=v=>v!==null&&typeof v==='object'&&!Array.isArray(v)&&Object.getPrototypeOf(v)===Object.prototype;
export class ReadError extends Error {constructor(code='unavailable'){super(code==='denied'?'Read not permitted.':code==='invalid_request'?'Invalid read request.':'Read unavailable.');this.code=code;}}
const fail=code=>{throw new ReadError(code);};
const uuid=v=>typeof v==='string'&&UUID.test(v);
export const SQL='SELECT oms.portal_i1_read($1::uuid,$2::uuid,$3::uuid,$4::text,$5::integer,$6::uuid,$7::uuid,$8::uuid,$9::text,$10::text) AS result';

// Reuse a runtime-owned signing key. Never generate/provision a live credential here.
export function createCursorCodec(key){
  if(!Buffer.isBuffer(key)||key.length<32) throw new TypeError('Existing runtime cursor key required.');
  const owned=Buffer.from(key);
  const sign=value=>createHmac('sha256',owned).update(value).digest();
  return Object.freeze({
    encode(value){const body=Buffer.from(JSON.stringify(value)).toString('base64url');return body+'.'+sign(body).toString('base64url');},
    decode(token){
      if(typeof token!=='string'||token.length>2048||!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token))fail('invalid_request');
      const [body,mac]=token.split('.');const received=Buffer.from(mac,'base64url');const expected=sign(body);
      if(received.length!==expected.length||!timingSafeEqual(received,expected))fail('invalid_request');
      try{return JSON.parse(Buffer.from(body,'base64url').toString('utf8'));}catch{fail('invalid_request');}
    }
  });
}

export function ownerFromSource(row,{referenceField='owner_principal_id',existenceAuthorized=false,labelAuthorized=false,sourceConfirmed=false,sourceAvailable=true}={}){
  if(!existenceAuthorized)return undefined; // no hidden placeholder revealing an owner.
  if(!sourceAvailable)return {state:'unavailable',label:null};
  const ref=row[referenceField];
  if(ref===null||ref===undefined){
    if(sourceConfirmed&&row.owner_absence_evidence)return {state:'absence_confirmed',label:null,evidence_ref:row.owner_absence_evidence};
    return {state:'unknown',label:null};
  }
  if(!sourceConfirmed||!uuid(ref))return {state:'unknown',label:null};
  if(labelAuthorized&&typeof row.owner_label==='string'&&row.owner_label.trim())return {state:'confirmed_named',ref,label:row.owner_label};
  return {state:'confirmed_unnamed',ref,label:null};
}

function parseParams(input){
  if(!plain(input))fail('invalid_request');
  const keys=['limit','cursor','project_id','id','code','source'];
  if(Object.keys(input).some(k=>!keys.includes(k)))fail('invalid_request');
  const p={limit:input.limit??50,cursor:input.cursor??null,project_id:input.project_id??null,id:input.id??null,code:input.code??null,source:input.source??null};
  if(!Number.isInteger(p.limit)||p.limit<1||p.limit>200)fail('invalid_request');
  if((p.id!==null&&!uuid(p.id))||(p.project_id!==null&&!uuid(p.project_id)))fail('invalid_request');
  if(p.code!==null&&(typeof p.code!=='string'||!p.code.trim()||p.code.length>80))fail('invalid_request');
  if(p.id!==null&&p.code!==null)fail('invalid_request');
  if(p.cursor!==null&&(typeof p.cursor!=='string'||p.cursor.length>2048))fail('invalid_request');
  return p;
}

function validatePage(result,resource,limit){
  if(!plain(result)||result.resource!==resource||!Array.isArray(result.items)||result.items.length>limit||typeof result.has_more!=='boolean'||(result.total!==null&&(!Number.isSafeInteger(result.total)||result.total<result.items.length))||typeof result.integrity_incomplete!=='boolean')fail('bad_result');
  if(result.coverage!=='complete'||typeof result.observed_at!=='string'||!Number.isFinite(Date.parse(result.observed_at)))fail('bad_result');
  if(result.has_more?!uuid(result.next_after):result.next_after!==null)fail('bad_result');
  if(!result.items.every(r=>plain(r)&&uuid(r.id)))fail('bad_result');
  const ids=result.items.map(r=>r.id.toLowerCase());
  if(new Set(ids).size!==ids.length||ids.some((id,i)=>i>0&&id<=ids[i-1]))fail('bad_result');
  if(result.has_more&&(ids.length===0||result.next_after.toLowerCase()!==ids.at(-1)))fail('bad_result');
  return result;
}

/** Injectable in the existing Portal API. No HTTP server, gateway or auth engine.
 * verifySession and authorize are mandatory existing trusted-server boundaries.
 * authorize returns {allowed,bindingId,authorizationVersion,fields}. Its result is
 * also enforced by the existing integration_binding allowlist in PostgreSQL.
 */
export function createI1Reader({query,verifySession,authorize,cursorCodec,notifyAdministrator,authorizeSource,now=()=>new Date()}={}){
  if([query,verifySession,authorize].some(f=>typeof f!=='function')||typeof cursorCodec?.encode!=='function'||typeof cursorCodec?.decode!=='function')throw new TypeError('Existing query, session, authorization and cursor boundaries required.');
  async function context(handle,op,params){
    let c,g;
    try {c=await verifySession(handle); if(!plain(c)||!uuid(c.principalId)||!uuid(c.workspaceId))fail('denied');
      g=await authorize(c,{operation:op.id,resource:params.source??op.resource,action:'read',projectId:params.project_id});
    }catch{fail('denied');}
    if(!plain(g)||g.allowed!==true||!uuid(g.bindingId)||typeof g.authorizationVersion!=='string'||!g.authorizationVersion||g.authorizationVersion.length>128||!Array.isArray(g.fields)||!g.fields.includes('id'))fail('denied');
    const resource=params.source??op.resource;
    const possible=[...RESOURCES[resource].fields,...(RESOURCES[resource].owner?['owner','owner_label']:[])];
    if(g.fields.some(f=>typeof f!=='string'||!possible.includes(f))||new Set(g.fields).size!==g.fields.length)fail('denied');
    return {principalId:c.principalId,workspaceId:c.workspaceId,bindingId:g.bindingId,authorizationVersion:g.authorizationVersion,fields:[...g.fields].sort(),totalAuthorized:g.totalAuthorized===true};
  }
  const same=(a,b)=>a.principalId===b.principalId&&a.workspaceId===b.workspaceId&&a.bindingId===b.bindingId&&a.authorizationVersion===b.authorizationVersion&&a.totalAuthorized===b.totalAuthorized&&JSON.stringify(a.fields)===JSON.stringify(b.fields);
  const cursorContext=(ctx,op,p)=>({v:1,actor:ctx.principalId,workspace:ctx.workspaceId,binding:ctx.bindingId,authority:ctx.authorizationVersion,fields:ctx.fields,totalAuthorized:ctx.totalAuthorized,operation:op.id,source:p.source??op.resource,project:p.project_id,id:p.id,code:p.code,limit:p.limit});
  async function run(operation,sessionHandle,parameters={}){
    const op=OPERATIONS[operation];if(!op)fail('invalid_request');const p=parseParams(parameters);
    const resource=p.source??op.resource;
    if(resource!==op.resource&&!(EXTRA_RESOURCES[operation]??[]).includes(resource))fail('invalid_request');
    if(['DA-07','DA-10','DA-19'].includes(operation)&&!p.id&&!p.code)fail('invalid_request');
    if(['DA-07','DA-10','DA-19'].includes(operation)&&p.cursor)fail('invalid_request');
    if(operation==='DA-26'&&!p.id)fail('invalid_request');
    const ctx=await context(sessionHandle,op,p);const bind=cursorContext(ctx,op,p);let after=null;
    if(p.cursor){const decoded=cursorCodec.decode(p.cursor);if(!plain(decoded)||!uuid(decoded.after)||JSON.stringify(decoded.context)!==JSON.stringify(bind))fail('invalid_request');after=decoded.after;}
    async function read(position){
      let output;try{output=await query(SQL,[ctx.bindingId,ctx.principalId,ctx.workspaceId,operation,p.limit,position,p.project_id,p.id,p.code,p.source]);}
      catch(e){if(e?.code==='42501'||e?.code==='SAM02')fail('denied');fail('unavailable');}
      if(!Array.isArray(output?.rows)||output.rows.length!==1)fail('bad_result');
      const page=validatePage(output.rows[0].result,resource,p.limit);
      if(ctx.totalAuthorized?(page.total===null):(page.total!==null))fail('bad_result');
      if(position===null&&!page.has_more&&page.total!==null&&page.total!==page.items.length)page.integrity_incomplete=true;
      if(position===null&&page.has_more&&page.total!==null&&page.total<=page.items.length)page.integrity_incomplete=true;
      const allowed=new Set(ctx.fields);if(allowed.has('owner_label'))allowed.delete('owner_label');
      for(const row of page.items){
        if(position!==null&&row.id.toLowerCase()<=position.toLowerCase())fail('bad_result');
        if(p.id!==null&&row.id.toLowerCase()!==p.id.toLowerCase())fail('bad_result');
        if(Object.keys(row).some(k=>!allowed.has(k)))fail('bad_result');
        if(row.workspace_id!==undefined&&row.workspace_id!==ctx.workspaceId)fail('bad_result');
        if(p.project_id&&row.project_id!==undefined&&row.project_id!==p.project_id)fail('bad_result');
        if(row.owner){
          const o=row.owner;
          if(!['confirmed_named','confirmed_unnamed','absence_confirmed','unknown','unavailable'].includes(o.state))fail('bad_result');
          if(o.state.startsWith('confirmed_')&&!uuid(o.ref))fail('bad_result');
          if(o.state==='confirmed_named'&&(!ctx.fields.includes('owner_label')||typeof o.label!=='string'||!o.label.trim()))fail('bad_result');
          if(o.state!=='confirmed_named'&&o.label!==null)fail('bad_result');
          if(o.state==='absence_confirmed'&&typeof o.evidence_ref!=='string')fail('bad_result');
          if(['unknown','unavailable','absence_confirmed'].includes(o.state)&&Object.hasOwn(o,'ref'))fail('bad_result');
        }
      }
      return page;
    }
    let page=await read(after);let recoveryAttempts=0;let changed=false;
    // Normal has_more is pagination, not failure. One extra read only for explicit unexpected truncation.
    if(page.integrity_incomplete){
      if(!same(ctx,await context(sessionHandle,op,p)))fail('denied');
      const first=page;page=await read(after);recoveryAttempts=1;
      changed=first.total!==page.total||JSON.stringify(first.items.map(x=>x.id))!==JSON.stringify(page.items.map(x=>x.id));
    }
    // Revalidate at the delivery boundary, including projection changes.
    if(!same(ctx,await context(sessionHandle,op,p)))fail('denied');
    const incomplete=page.integrity_incomplete;
    const state=incomplete?'partial':page.items.length===0&&!page.has_more&&after===null?'empty':'confirmed';
    const warnings=[];
    if(incomplete){
      warnings.push('incomplete_authorized_read');
      if(typeof notifyAdministrator==='function'){
        // Existing channel must deduplicate this deterministic correlation key.
        const key=createHash('sha256').update(JSON.stringify([ctx.bindingId,ctx.principalId,operation,ctx.authorizationVersion,p.project_id,p.id,p.code])).digest('hex');
        try{await notifyAdministrator({kind:'incomplete_authorized_read',correlation:key,deduplicationKey:key});}catch{warnings.push('administrator_notification_unconfirmed');}
      }else warnings.push('administrator_notification_unavailable');
    }
    const doc={contract_version:'oms-i1.internal/1',operation,resource,state,generated_at:now().toISOString(),items:page.items,
      coverage:{state:incomplete||page.has_more||after!==null?'partial':'complete',basis:'authorized_query_snapshot',known_minimum:page.items.length},
      counts:{total:incomplete?null:page.total,basis:incomplete?'unknown':ctx.totalAuthorized?'authorized_query_snapshot':'withheld'},
      pagination:{limit:p.limit,has_more:page.has_more,next_cursor:page.has_more?cursorCodec.encode({context:bind,after:page.next_after}):null,order:'id_asc'},
      provenance:{source:'postgresql:oms',observed_at:page.observed_at,source_modified_at:null,mode:'live',read_only:true,integrity_validated:!incomplete},
      recovery:{attempts:recoveryAttempts,source_changed:changed},warnings};
    const limitations={
      'DA-05':['polymorphic_audit_scope_and_decision_outcome_mapping_unverified'],
      'DA-07':['external_reference_resolution_not_bound'],
      'DA-09':['related_collection_coverage_is_independent'],
      'DA-10':['external_reference_resolution_not_bound'],
      'DA-13':['capability_and_organizational_relation_contract_pending'],
      'DA-27':['caller_must_bind_the_original_operation_and_verified_query_scope']
    };
    if(limitations[operation])doc.limitations=limitations[operation];
    if(['DA-07','DA-10','DA-19'].includes(operation)){
      if(!p.id&&!p.code)fail('invalid_request');
      doc.resolution=incomplete?'unknown':page.items.length===0?'absence_confirmed':page.items.length===1&&!page.has_more?'confirmed':'ambiguous';
    }
    if(operation==='DA-14')doc.definition={state:'unknown',reason:'human_validation_and_type_rubric_required'};
    if(operation==='DA-16')doc.operational_state={state:'unknown',reason:'deployment_state_is_not_operational_telemetry'};
    if(operation==='DA-17')doc.history={state:'unknown',reason:'historical_identity_relations_not_in_baseline'};
    if(operation==='DA-20')doc.impact={state:'unknown',reason:'dependency_does_not_prove_impediment_impact'};
    if(operation==='DA-21')doc.action={proposed:'unknown',authorized:'unknown',performed:'unknown'};
    if(operation==='DA-22')doc.accepted_resolution={state:'unknown',reason:'status_alone_does_not_accredit_resolution'};
    if(operation==='DA-25')doc.probative_value={technical:'unknown',verified:'unknown',accepted:'unknown'};
    if(operation==='DA-26'){
      if(!p.id||page.items.length!==1||(page.total!==null&&page.total!==1)||page.has_more||incomplete)fail('denied');
      const link=page.items[0].canonical_url;
      let url;try{url=new URL(link);}catch{fail('denied');}
      if(url.protocol!=='https:'||url.username||url.password||!['app.notion.com','www.notion.so','notion.so','github.com'].includes(url.hostname)||[...url.searchParams.keys()].some(k=>/token|secret|auth|key|signature|credential/i.test(k)))fail('denied');
      if(typeof authorizeSource!=='function'||await authorizeSource({sessionHandle,referenceId:p.id,url:url.href})!==true)fail('denied');
      if(!same(ctx,await context(sessionHandle,op,p)))fail('denied');
      doc.open={url:url.href,authentication:'direct_provider',forward_credentials:false};
    }
    return doc;
  }
  return Object.freeze({run,operations:OPERATIONS});
}
