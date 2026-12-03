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
async function about(t:string){const r=await fetch("https://www.googleapis.com/drive/v3/about?fields=user(emailAddress,displayName)",{headers:{Authorization:"Bearer "+t}});if(!r.ok)throw Error("drive");return (await r.json()).user}

Deno.serve(async req=>{
if(req.method==="OPTIONS")return new Response(null,{headers:cors});
try{
if(req.method!=="GET")return json({error:"Method"},405);
const u=new URL(req.url), k=u.searchParams.get("key"), photo=u.searchParams.get("photo");
const event=u.searchParams.get("event");let owner=null;
let query=db.from("events").select("id,name,event_date,venue,gallery_owner,cover_photo_id,cover_x,cover_y,face_search_enabled,face_index_status");
if(event){const jwt=req.headers.get("Authorization")?.match(/^Bearer (.+)$/)?.[1];if(!jwt)return json({error:"Unauthorized"},401);const {data:{user},error}=await db.auth.getUser(jwt);if(error||!user||!await admin(user.id))return json({error:"Forbidden"},403);owner=user.id;query=query.eq("id",event)}
else{if(!k||!/^[0-9a-f-]{36}$/i.test(k))return json({error:"Not found"},404);query=query.eq("gallery_token",k).eq("status","published").gt("expires_at",new Date().toISOString())}
const e=await query.maybeSingle();
if(e.error||!e.data||!(owner||e.data.gallery_owner))return json({error:"Gallery unavailable"},404);
const cats=await db.from("categories").select("id,name").eq("event_id",e.data.id).order("name");
if(cats.error)throw Error("categories");
if(!photo){
const pageSize=300,offsetValue=u.searchParams.get("offset")||"0",offset=Number(offsetValue);
if(!Number.isSafeInteger(offset)||offset<0||offset>100000)return json({error:"Invalid gallery page"},400);
const counts=await Promise.all(cats.data.map(c=>db.from("photos").select("id",{count:"exact",head:true}).eq("category_id",c.id).not("drive_file_id","is",null)));
if(counts.some(x=>x.error))throw Error("photos");
let skip=offset,remaining=pageSize+1;
const slices:{categoryId:string;from:number;to:number}[]=[];
for(let i=0;i<cats.data.length&&remaining>0;i++){
 const count=counts[i].count||0;
 if(skip>=count){skip-=count;continue}
 const take=Math.min(remaining,count-skip);
 slices.push({categoryId:cats.data[i].id,from:skip,to:skip+take-1});
 remaining-=take;skip=0;
}
const results=await Promise.all(slices.map(s=>db.from("photos").select("id,category_id,filename").eq("category_id",s.categoryId).not("drive_file_id","is",null).order("filename",{ascending:true}).order("id",{ascending:true}).range(s.from,s.to)));
if(results.some(x=>x.error))throw Error("photos");
const rows=results.flatMap(x=>x.data||[]),hasMore=rows.length>pageSize,page=rows.slice(0,pageSize);
return json({name:e.data.name,date:e.data.event_date,venue:e.data.venue,categories:cats.data,photos:page,hasMore,nextOffset:offset+page.length,cover:e.data.cover_photo_id,coverX:e.data.cover_x,coverY:e.data.cover_y,faceSearchAvailable:e.data.face_search_enabled&&e.data.face_index_status==="completed"});
}
if(!/^[0-9a-f-]{36}$/i.test(photo))return json({error:"Not found"},404);
const f=await db.from("photos").select("drive_file_id,category_id,preview_1920_id,preview_2560_id").eq("id",photo).maybeSingle();
if(f.error||!f.data?.drive_file_id||!cats.data.some(c=>c.id===f.data.category_id))return json({error:"Not found"},404);
const conn=await db.from("drive_connections").select("encrypted_token").eq("user_id",owner||e.data.gallery_owner).single();
if(conn.error)throw Error("connection");
const t=await token({grant_type:"refresh_token",refresh_token:await unseal(conn.data.encrypted_token)});
if(!t.ok)throw Error("token");
const size=u.searchParams.get("size");const download=u.searchParams.get("download")==="1";
const res=await fetch("https://www.googleapis.com/drive/v3/files/"+encodeURIComponent(!download&&size==="1920"&&f.data.preview_1920_id?f.data.preview_1920_id:!download&&size==="2560"&&f.data.preview_2560_id?f.data.preview_2560_id:f.data.drive_file_id)+"?alt=media",{headers:{Authorization:"Bearer "+t.data.access_token}});
const mime=res.headers.get("content-type")||"";
if(!res.ok||!["image/jpeg","image/png","image/webp"].includes(mime.split(";")[0]))return json({error:"Image unavailable"},404);
return new Response(res.body,{headers:{"Content-Type":mime,"Cache-Control":event||download?"no-store":"private, max-age=300",...(download?{"Content-Disposition":"attachment; filename=\"photo."+({"image/jpeg":"jpg","image/png":"png","image/webp":"webp"}[mime.split(";")[0]]||"jpg")+"\""}:{}),"X-Content-Type-Options":"nosniff","Referrer-Policy":"no-referrer","Access-Control-Allow-Origin":origin}});
}catch{return json({error:"Gallery operation failed"},500)}
});
