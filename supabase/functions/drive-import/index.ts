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
if(req.method!=="POST")return json({error:"Method"},405);
const jwt=req.headers.get("Authorization")?.match(/^Bearer (.+)$/)?.[1];if(!jwt)return json({error:"Unauthorized"},401);
const {data:{user},error}=await db.auth.getUser(jwt);if(error||!user||!await admin(user.id))return json({error:"Forbidden"},403);
const {action,folderId,folderIds,eventId,date,name,venue}=await req.json();
if(action==='delete'){const r=await db.from('events').delete().eq('id',eventId).select('id').single();if(r.error)return json({error:'מחיקת האירוע נכשלה'},400);return json({deleted:true})}
const conn=await db.from("drive_connections").select("encrypted_token").eq("user_id",user.id).single();if(conn.error)return json({error:"Connect Google Drive"},400);
const t=await token({grant_type:"refresh_token",refresh_token:await unseal(conn.data.encrypted_token)});if(!t.ok)return json({error:"Reconnect Google Drive"},400);
if(!String(t.data.scope||"").includes("https://www.googleapis.com/auth/drive.readonly"))return json({error:"יש לחבר מחדש את הדרייב עם הרשאת קריאה"},400);
const headers={Authorization:"Bearer "+t.data.access_token};
const valid=(x:any)=>typeof x==="string"&&/^[a-zA-Z0-9_-]+$/.test(x);
const folderMime="application/vnd.google-apps.folder";
async function google(path:string){const r=await fetch("https://www.googleapis.com/drive/v3/"+path,{headers});if(!r.ok)throw Error("Drive error "+r.status);return await r.json()}
async function children(id:string,onlyFolders=false){if(!valid(id))throw Error("Invalid folder");let out:any[]=[],page="";do{const q="'"+id+"' in parents and trashed = false"+(onlyFolders?" and mimeType = '"+folderMime+"'":"");const d=await google("files?"+new URLSearchParams({q,fields:"nextPageToken,files(id,name,mimeType)",pageSize:"1000",orderBy:"name",...(page?{pageToken:page}:{})}));out.push(...d.files);page=d.nextPageToken||""}while(page);return out}
if(action==="browse")return json({folders:await children(folderId||"root",true)});
let event:any=null;
let sources:string[]=Array.isArray(folderIds)?[...new Set<string>(folderIds)]:folderId?[folderId]:[];
if(action==="sync"||action==="append"){const r=await db.from("events").select("*").eq("id",eventId).single();if(r.error|| (r.data.gallery_owner&&r.data.gallery_owner!==user.id))return json({error:"Event not accessible"},403);event=r.data;if(action==="sync")sources=event.drive_folder_ids||[]}
else if(action!=="import")return json({error:"Unknown action"},400);
if(!sources.length||sources.length>100||sources.some(x=>!valid(x)||x==="root"))return json({error:"בחר תיקיות"},400);
const groups=new Map<string,Map<string,any>>();
async function scan(id:string,name:string,depth:number,root=false){if(depth>12)throw Error("Folder depth exceeds limit");for(const f of await children(id)){if(f.mimeType===folderMime)await scan(f.id,root?f.name:name+" / "+f.name,depth+1,false);else if(["image/jpeg","image/png","image/webp"].includes(f.mimeType)){if(!groups.has(name))groups.set(name,new Map());groups.get(name)!.set(f.id,f)}}}
for(const source of sources){const meta=await google("files/"+source+"?fields=id,name,mimeType,trashed");if(meta.trashed||meta.mimeType!==folderMime)throw Error("Invalid folder");await scan(source,meta.name,0,true)}
if(!groups.size)return json({error:"לא נמצאו תמונות נתמכות בתיקיות"},400);
if(!event){if(typeof date!=="string"||!/^\d{4}-\d{2}-\d{2}$/.test(date)||typeof name!=="string"||!name.trim())return json({error:"יש להזין שם ותאריך"},400);const r=await db.from("events").insert({name:name.trim().slice(0,100),event_date:date,venue:String(venue||"").slice(0,100),drive_folder_ids:sources,gallery_owner:user.id}).select().single();if(r.error)throw Error("Event creation failed");event=r.data}
else if(action==="append"){const all=[...new Set([...(event.drive_folder_ids||[]),...sources])];const r=await db.from("events").update({drive_folder_ids:all,gallery_owner:user.id}).eq("id",event.id);if(r.error)throw Error("Source registration failed")}
let added=0;const seen=new Set<string>();const cats=await db.from("categories").select("id,name,sort_order").eq("event_id",event.id).order("sort_order",{ascending:true}).order("name",{ascending:true});if(cats.error)throw Error("Categories lookup failed");
for(const c of cats.data){for(let i=0;;i+=500){const r=await db.from("photos").select("drive_file_id").eq("category_id",c.id).order("id").range(i,i+499);if(r.error)throw Error("Photos lookup failed");for(const f of r.data)seen.add(f.drive_file_id);if(r.data.length<500)break}}
let nextCategoryOrder=Math.max(0,...cats.data.map((c:any)=>Number(c.sort_order)||0))+10;for(const [name,files] of groups){let c=cats.data.find((x:any)=>x.name===name);if(!c){const r=await db.from("categories").insert({event_id:event.id,name,sort_order:nextCategoryOrder}).select("id,name,sort_order").single();if(r.error)throw Error("Category creation failed");c=r.data;cats.data.push(c);nextCategoryOrder+=10}const rows=[];for(const f of files.values()){if(seen.has(f.id))continue;seen.add(f.id);rows.push({category_id:c.id,filename:f.name,drive_file_id:f.id})}for(let i=0;i<rows.length;i+=200){const batch=rows.slice(i,i+200);const r=await db.from("photos").insert(batch);if(r.error)throw Error("Photo registration failed; retry sync");added+=batch.length}}
return json({eventId:event.id,added,categories:groups.size});
}catch(e){return json({error:e instanceof Error?e.message:"Import failed"},500)}
});