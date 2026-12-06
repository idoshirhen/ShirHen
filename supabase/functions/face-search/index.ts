import {createClient} from "npm:@supabase/supabase-js@2.49.4";

const origin="https://idoshirhen.github.io";
const cors={"Access-Control-Allow-Origin":origin,"Access-Control-Allow-Headers":"authorization, apikey, content-type, x-client-info","Access-Control-Allow-Methods":"GET, POST, OPTIONS","Cache-Control":"no-store"};
const json=(value:unknown,status=200)=>new Response(JSON.stringify(value),{status,headers:{...cors,"Content-Type":"application/json"}});
const env=(name:string)=>Deno.env.get(name)||"";
const db=createClient(env("SUPABASE_URL"),env("SUPABASE_SERVICE_ROLE_KEY"),{auth:{persistSession:false}});

async function gallery(key:string){
  if(!/^[0-9a-f-]{36}$/i.test(key))return null;
  const {data,error}=await db.from("events").select("id,face_search_enabled,face_index_status").eq("gallery_token",key).eq("status","published").gt("expires_at",new Date().toISOString()).maybeSingle();
  if(error||!data||!data.face_search_enabled||data.face_index_status!=="completed")return null;
  return data;
}

Deno.serve(async(req:Request)=>{
  if(req.method==="OPTIONS")return new Response(null,{headers:cors});
  try{
    if(req.method==="GET"){
      const u=new URL(req.url),event=await gallery(u.searchParams.get("key")||"");
      if(!event)return json({error:"Face search unavailable"},404);
      if(u.searchParams.get("action")!=="people")return json({error:"Unknown action"},400);
      const offset=Math.max(0,Math.min(1000,Number(u.searchParams.get("offset")||0)));
      if(!Number.isSafeInteger(offset))return json({error:"Invalid offset"},400);
      const rawMinFaces=u.searchParams.get("minFaces");
      const minFaces=rawMinFaces===null||rawMinFaces==="25"?25:rawMinFaces==="1"?1:NaN;
      if(!Number.isSafeInteger(minFaces))return json({error:"Invalid people filter"},400);
      const [{data,error,count},{count:allCount,error:allError}]=await Promise.all([
        db.from("face_people").select("id,face_count,representative_photo_id,representative_x,representative_y,representative_width,representative_height",{count:"exact"}).eq("event_id",event.id).is("merged_into",null).gte("face_count",minFaces).order("face_count",{ascending:false}).order("id").range(offset,offset+99),
        db.from("face_people").select("id",{count:"exact",head:true}).eq("event_id",event.id).is("merged_into",null)
      ]);
      if(error||allError)throw Error("Could not load people");
      return json({people:data||[],totalCount:count||0,allCount:allCount||0,minFaces,nextOffset:offset+(data||[]).length,hasMore:(data||[]).length===100});
    }
    if(req.method==="POST"){
      const body=await req.json(),event=await gallery(String(body.key||""));
      if(!event)return json({error:"Face search unavailable"},404);
      const ids=Array.isArray(body.personIds)?body.personIds.map(String):[];
      if(ids.length>20||ids.some((id:string)=>!/^[0-9a-f-]{36}$/i.test(id)))return json({error:"Invalid people selection"},400);
      const mode=body.mode==="all"?"all":"any";
      const peopleCount=Number(body.peopleCount||0);
      const minPeople=peopleCount===1?1:peopleCount===2?2:peopleCount===3?3:1;
      const maxPeople=peopleCount===1?1:peopleCount===2?2:null;
      const offset=Number(body.offset||0);
      if(!Number.isSafeInteger(offset)||offset<0||offset>100000)return json({error:"Invalid offset"},400);
      const {data,error}=await db.rpc("search_face_photos",{p_event_id:event.id,p_person_ids:ids,p_match_mode:mode,p_min_people:minPeople,p_max_people:maxPeople,p_offset:offset,p_limit:300});
      if(error)throw Error("Could not search photos");
      const photos=data||[];
      let totalCount:number|undefined;
      if(offset===0){
        const {data:countData,error:countError}=await db.rpc("count_face_search_photos",{p_event_id:event.id,p_person_ids:ids,p_match_mode:mode,p_min_people:minPeople,p_max_people:maxPeople});
        if(countError)throw Error("Could not count matching photos");
        totalCount=Number(countData||0);
      }
      return json({photos,totalCount,hasMore:photos.length===300,nextOffset:offset+photos.length});
    }
    return json({error:"Method not allowed"},405);
  }catch(error){
    return json({error:error instanceof Error?error.message:"Face search failed"},500);
  }
});
