import {createClient} from "npm:@supabase/supabase-js@2.49.4";
const origin="https://idoshirhen.github.io", home=origin+"/ShirHen/admin.html";
const redirect="https://gujkhramktnnfipblryt.supabase.co/functions/v1/drive-oauth";
const cors={"Access-Control-Allow-Origin":origin,"Access-Control-Allow-Headers":"authorization, apikey, content-type, x-client-info","Access-Control-Allow-Methods":"POST, OPTIONS","Cache-Control":"no-store"};
const json=(x:unknown,status=200)=>new Response(JSON.stringify(x),{status,headers:{...cors,"Content-Type":"application/json"}});
const back=(s:string)=>new Response(null,{status:303,headers:{Location:home+"?drive="+s,"Cache-Control":"no-store","Referrer-Policy":"no-referrer"}});
const env=(n:string)=>Deno.env.get(n)||"";
const db=createClient(env("SUPABASE_URL"),env("SUPABASE_SERVICE_ROLE_KEY"),{auth:{persistSession:false}});
const enc=new TextEncoder();
async function key(){return crypto.subtle.importKey("raw",await crypto.subtle.digest("SHA-256",enc.encode("shirhen-drive-v1:"+env("SUPABASE_SERVICE_ROLE_KEY"))),"AES-GCM",false,["encrypt","decrypt"])}
async function seal(t:string){const iv=crypto.getRandomValues(new Uint8Array(12));const c=new Uint8Array(await crypto.subtle.encrypt({name:"AES-GCM",iv},await key(),enc.encode(t)));return btoa(String.fromCharCode(...iv,...c))}
async function unseal(t:string){const b=Uint8Array.from(atob(t),x=>x.charCodeAt(0));return new TextDecoder().decode(await crypto.subtle.decrypt({name:"AES-GCM",iv:b.slice(0,12)},await key(),b.slice(12)))}
async function admin(id:string){const {data,error}=await db.from("studio_admins").select("user_id").eq("user_id",id).maybeSingle();return !error&&!!data}
async function token(params:Record<string,string>){const r=await fetch("https://oauth2.googleapis.com/token",{method:"POST",body:new URLSearchParams({...params,client_id:env("GOOGLE_CLIENT_ID"),client_secret:env("GOOGLE_CLIENT_SECRET")})});return {ok:r.ok,data:await r.json()}}
type CachedToken={value:string;expiresAt:number};
const accessTokens=new Map<string,CachedToken>();
const tokenRefreshes=new Map<string,Promise<string>>();
async function driveAccessToken(owner:string){
 const cached=accessTokens.get(owner);if(cached&&cached.expiresAt>Date.now()+60_000)return cached.value;
 const pending=tokenRefreshes.get(owner);if(pending)return pending;
 const refresh=(async()=>{
  const conn=await db.from("drive_connections").select("encrypted_token").eq("user_id",owner).single();
  if(conn.error)throw Error("connection");
  const result=await token({grant_type:"refresh_token",refresh_token:await unseal(conn.data.encrypted_token)});
  if(!result.ok||!result.data?.access_token)throw Error("token");
  const expiresIn=Number(result.data.expires_in)||3600;
  accessTokens.set(owner,{value:result.data.access_token,expiresAt:Date.now()+Math.max(60,expiresIn-120)*1000});
  return result.data.access_token as string;
 })();
 tokenRefreshes.set(owner,refresh);
 try{return await refresh}finally{tokenRefreshes.delete(owner)}
}
async function about(t:string){const r=await fetch("https://www.googleapis.com/drive/v3/about?fields=user(emailAddress,displayName)",{headers:{Authorization:"Bearer "+t}});if(!r.ok)throw Error("drive");return (await r.json()).user}

Deno.serve(async req=>{
if(req.method==="OPTIONS")return new Response(null,{headers:cors});
try{
if(req.method!=="GET")return json({error:"Method"},405);
const u=new URL(req.url), k=u.searchParams.get("key"), photo=u.searchParams.get("photo");
const event=u.searchParams.get("event");let owner=null;
let query=db.from("events").select("id,name,event_date,venue,status,expires_at,gallery_owner,cover_photo_id,cover_x,cover_y,mobile_cover_photo_id,mobile_cover_x,mobile_cover_y,face_search_enabled,face_index_status,drive_folder_ids");
if(event){const jwt=req.headers.get("Authorization")?.match(/^Bearer (.+)$/)?.[1];if(!jwt)return json({error:"Unauthorized"},401);const {data:{user},error}=await db.auth.getUser(jwt);if(error||!user||!await admin(user.id))return json({error:"Forbidden"},403);owner=user.id;query=query.eq("id",event)}
else{if(!k||!/^[0-9a-f-]{36}$/i.test(k))return json({error:"Not found"},404);query=query.eq("gallery_token",k)}
const e=await query.maybeSingle();
if(e.error||!e.data)return json({error:"Not found"},404);
if(!owner){
 if(e.data.status!=="published")return json({error:"Not found"},404);
 if(e.data.expires_at&&new Date(e.data.expires_at).getTime()<=Date.now())return json({error:"Gallery expired",expired:true},410);
}
if(!(owner||e.data.gallery_owner))return json({error:"Gallery unavailable"},404);
if(u.searchParams.get("folders")==="1"){
 const ids=Array.isArray(e.data.drive_folder_ids)?e.data.drive_folder_ids:[];
 const accessToken=await driveAccessToken(owner||e.data.gallery_owner);
 const childFolders=await Promise.all(ids.map(async id=>{
  const r=await fetch("https://www.googleapis.com/drive/v3/files/"+encodeURIComponent(id)+"?fields=id,name,mimeType,parents,webViewLink",{headers:{Authorization:"Bearer "+accessToken}});
  if(!r.ok)return null;
  const f=await r.json();
  if(f.mimeType!=="application/vnd.google-apps.folder")return null;
  return {id:f.id,name:f.name,url:f.webViewLink||"https://drive.google.com/drive/folders/"+encodeURIComponent(f.id),parentId:f.parents?.[0]||null};
 }));
 const validFolders=childFolders.filter(Boolean);
 const parentId=validFolders[0]?.parentId;
 if(parentId&&validFolders.every(f=>f.parentId===parentId)){
  const r=await fetch("https://www.googleapis.com/drive/v3/files/"+encodeURIComponent(parentId)+"?fields=id,name,mimeType,webViewLink,permissions(type,role)",{headers:{Authorization:"Bearer "+accessToken}});
  if(r.ok){
   const parent=await r.json();
   const publicReader=(parent.permissions||[]).some(p=>p.type==="anyone"&&(p.role==="reader"||p.role==="writer"||p.role==="owner"));
   if(parent.mimeType==="application/vnd.google-apps.folder"&&publicReader)return json({folders:[{id:parent.id,name:parent.name,url:parent.webViewLink||"https://drive.google.com/drive/folders/"+encodeURIComponent(parent.id)}],singleArchiveFolder:true});
  }
 }
 return json({folders:validFolders.map(({parentId,...folder})=>folder),singleArchiveFolder:false});
}
if(!photo){
const pageSize=300,offsetValue=u.searchParams.get("offset")||"0",offset=Number(offsetValue);
if(!Number.isSafeInteger(offset)||offset<0||offset>100000)return json({error:"Invalid gallery page"},400);
const categories=offset===0?await db.from("categories").select("id,name,sort_order").eq("event_id",e.data.id).order("sort_order",{ascending:true}).order("name",{ascending:true}):null;
if(categories?.error)throw Error("categories");
const result=await db.rpc("shirhen_gallery_page",{p_event_id:e.data.id,p_offset:offset,p_limit:pageSize+1});
if(result.error)throw Error("photos");
const rows=result.data||[],hasMore=rows.length>pageSize,page=rows.slice(0,pageSize);
return json({name:e.data.name,date:e.data.event_date,venue:e.data.venue,categories:categories?.data,photos:page,hasMore,nextOffset:offset+page.length,cover:e.data.cover_photo_id,coverX:e.data.cover_x,coverY:e.data.cover_y,mobileCover:e.data.mobile_cover_photo_id,mobileCoverX:e.data.mobile_cover_x,mobileCoverY:e.data.mobile_cover_y,faceSearchAvailable:e.data.face_search_enabled&&e.data.face_index_status==="completed"});
}
if(!/^[0-9a-f-]{36}$/i.test(photo))return json({error:"Not found"},404);
const f=await db.from("photos").select("drive_file_id,filename,preview_960_id,preview_1920_id,preview_2560_id,categories!inner(event_id)").eq("id",photo).eq("categories.event_id",e.data.id).maybeSingle();
if(f.error||!f.data?.drive_file_id)return json({error:"Not found"},404);
const accessToken=await driveAccessToken(owner||e.data.gallery_owner);
const size=u.searchParams.get("size");const download=u.searchParams.get("download")==="1";
const res=await fetch("https://www.googleapis.com/drive/v3/files/"+encodeURIComponent(!download&&size==="960"&&(f.data.preview_960_id||f.data.preview_1920_id)?(f.data.preview_960_id||f.data.preview_1920_id):!download&&size==="1920"&&f.data.preview_1920_id?f.data.preview_1920_id:!download&&size==="2560"&&f.data.preview_2560_id?f.data.preview_2560_id:f.data.drive_file_id)+"?alt=media",{headers:{Authorization:"Bearer "+accessToken}});
const mime=res.headers.get("content-type")||"";
if(!res.ok||!["image/jpeg","image/png","image/webp"].includes(mime.split(";")[0]))return json({error:"Image unavailable"},404);
return new Response(res.body,{headers:{"Content-Type":mime,"Cache-Control":event||download?"no-store":"private, max-age=300",...(download?{"Content-Disposition":"attachment; filename*=UTF-8''"+encodeURIComponent(String(f.data.filename||"photo").replace(/[\\/\r\n\0]/g,"_").slice(0,180))}:{}),"X-Content-Type-Options":"nosniff","Referrer-Policy":"no-referrer","Access-Control-Allow-Origin":origin}});
}catch{return json({error:"Gallery operation failed"},500)}
});
