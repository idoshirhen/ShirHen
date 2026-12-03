import {createClient} from "npm:@supabase/supabase-js@2.49.4";

const origin="https://idoshirhen.github.io";
const cors={"Access-Control-Allow-Origin":origin,"Access-Control-Allow-Headers":"authorization, apikey, content-type, x-client-info","Access-Control-Allow-Methods":"POST, OPTIONS","Cache-Control":"no-store"};
const json=(value:unknown,status=200)=>new Response(JSON.stringify(value),{status,headers:{...cors,"Content-Type":"application/json"}});
const env=(name:string)=>Deno.env.get(name)||"";
const db=createClient(env("SUPABASE_URL"),env("SUPABASE_SERVICE_ROLE_KEY"),{auth:{persistSession:false}});

async function requireAdmin(req:Request){
  const jwt=req.headers.get("Authorization")?.match(/^Bearer (.+)$/)?.[1];
  if(!jwt)throw new Response(JSON.stringify({error:"Unauthorized"}),{status:401,headers:{...cors,"Content-Type":"application/json"}});
  const {data:{user},error}=await db.auth.getUser(jwt);
  if(error||!user)throw new Response(JSON.stringify({error:"Unauthorized"}),{status:401,headers:{...cors,"Content-Type":"application/json"}});
  const {data:admin,error:adminError}=await db.from("studio_admins").select("user_id").eq("user_id",user.id).maybeSingle();
  if(adminError||!admin)throw new Response(JSON.stringify({error:"Forbidden"}),{status:403,headers:{...cors,"Content-Type":"application/json"}});
  return user.id;
}

function safeFaces(input:unknown){
  if(!Array.isArray(input)||input.length>30)throw Error("Invalid face list");
  return input.map((face:any)=>{
    const embedding=Array.isArray(face?.embedding)?face.embedding.map(Number):[];
    if(embedding.length!==128||embedding.some((n:number)=>!Number.isFinite(n)))throw Error("Invalid face embedding");
    const result={embedding,x:Number(face.x),y:Number(face.y),width:Number(face.width),height:Number(face.height),confidence:Number(face.confidence??0)};
    if(Object.values(result).some(v=>typeof v==="number"&&!Number.isFinite(v)))throw Error("Invalid face data");
    if(result.x<0||result.y<0||result.width<=0||result.height<=0||result.x+result.width>1.001||result.y+result.height>1.001||result.confidence<0||result.confidence>1)throw Error("Invalid face bounds");
    return result;
  });
}

Deno.serve(async(req:Request)=>{
  if(req.method==="OPTIONS")return new Response(null,{headers:cors});
  if(req.method!=="POST")return json({error:"Method not allowed"},405);
  try{
    const userId=await requireAdmin(req);
    const body=await req.json();
    const eventId=String(body.eventId||"");
    if(!/^[0-9a-f-]{36}$/i.test(eventId))return json({error:"Invalid event"},400);
    const {data:event,error:eventError}=await db.from("events").select("id,face_search_enabled,face_index_total,face_index_processed,face_index_faces,face_index_status").eq("id",eventId).maybeSingle();
    if(eventError||!event)return json({error:"Event not found"},404);

    if(body.action==="start"){
      const {data:categories,error:categoryError}=await db.from("categories").select("id").eq("event_id",eventId);
      if(categoryError)throw Error("Could not read event categories");
      let total=0;
      for(const category of categories||[]){
        const {count,error}=await db.from("photos").select("id",{count:"exact",head:true}).eq("category_id",category.id).not("drive_file_id","is",null).is("face_scanned_at",null);
        if(error)throw Error("Could not count photos to scan");
        total+=count||0;
      }
      const status=total?"processing":"completed";
      const {error:updateError}=await db.from("events").update({face_search_enabled:true,face_index_total:total,face_index_processed:0,face_index_status:status}).eq("id",eventId);
      if(updateError)throw Error("Could not start face scan");
      return json({status,total,processed:0,faces:event.face_index_faces||0,enabled:true});
    }

    if(body.action==="status")return json({status:event.face_index_status,total:event.face_index_total,processed:event.face_index_processed,faces:event.face_index_faces,enabled:event.face_search_enabled});

    if(body.action==="stop"){
      const {error}=await db.from("events").update({face_index_status:"partial"}).eq("id",eventId);
      if(error)throw Error("Could not pause face scan");
      return json({status:"partial",processed:event.face_index_processed,total:event.face_index_total});
    }

    if(body.action==="index_photo"){
      if(!event.face_search_enabled)return json({error:"Face search is disabled"},409);
      const photoId=String(body.photoId||"");
      if(!/^[0-9a-f-]{36}$/i.test(photoId))return json({error:"Invalid photo"},400);
      const faces=safeFaces(body.faces);
      const {data,error}=await db.rpc("index_photo_faces",{p_event_id:eventId,p_photo_id:photoId,p_faces:faces,p_match_threshold:0.65});
      if(error)throw Error(error.message||"Could not save face scan");
      return json(data);
    }

    return json({error:"Unknown action"},400);
  }catch(error){
    if(error instanceof Response)return error;
    return json({error:error instanceof Error?error.message:"Face scan failed"},500);
  }
});
