import { createClient } from "npm:@supabase/supabase-js@2.49.4";

const origin = "https://idoshirhen.github.io";
const cors = {
  "Access-Control-Allow-Origin": origin,
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Cache-Control": "no-store",
};
const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { ...cors, "Content-Type": "application/json" },
  });
const env = (name: string) => Deno.env.get(name) || "";
const db = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"), {
  auth: { persistSession: false },
});
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

async function findEvent(key: string) {
  if (!uuid.test(key)) return null;
  const { data, error } = await db
    .from("events")
    .select("id,gallery_owner")
    .eq("gallery_token", key)
    .eq("status", "published")
    .gt("expires_at", new Date().toISOString())
    .maybeSingle();
  if (error) throw error;
  return data?.gallery_owner ? data : null;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: cors });
  try {
    const url = new URL(req.url);
    const body = req.method === "POST" ? await req.json() : null;
    const key = req.method === "POST" ? body?.key : url.searchParams.get("key");
    if (typeof key !== "string") return json({ error: "Gallery unavailable" }, 404);
    const event = await findEvent(key);
    if (!event) return json({ error: "Gallery unavailable" }, 404);

    if (req.method === "GET") {
      const photoIds: string[] = [];
      for (let from = 0; from < 10000; from += 1000) {
        const { data, error } = await db
          .from("event_favorites")
          .select("photo_id")
          .eq("event_id", event.id)
          .order("created_at", { ascending: true })
          .range(from, from + 999);
        if (error) throw error;
        photoIds.push(...(data || []).map((row) => row.photo_id as string));
        if (!data || data.length < 1000) break;
      }
      return json({ photoIds });
    }

    if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
    const photoId = body?.photoId;
    const favorite = body?.favorite;
    if (typeof photoId !== "string" || !uuid.test(photoId) || typeof favorite !== "boolean") {
      return json({ error: "Invalid favorite request" }, 400);
    }

    const photo = await db.from("photos").select("category_id").eq("id", photoId).maybeSingle();
    if (photo.error) throw photo.error;
    if (!photo.data?.category_id) return json({ error: "Photo not found" }, 404);
    const category = await db
      .from("categories")
      .select("id")
      .eq("id", photo.data.category_id)
      .eq("event_id", event.id)
      .maybeSingle();
    if (category.error) throw category.error;
    if (!category.data) return json({ error: "Photo not found" }, 404);

    if (favorite) {
      const result = await db
        .from("event_favorites")
        .upsert({ event_id: event.id, photo_id: photoId }, {
          onConflict: "event_id,photo_id",
          ignoreDuplicates: true,
        });
      if (result.error) throw result.error;
    } else {
      const result = await db
        .from("event_favorites")
        .delete()
        .eq("event_id", event.id)
        .eq("photo_id", photoId);
      if (result.error) throw result.error;
    }
    return json({ photoId, favorited: favorite });
  } catch {
    return json({ error: "Could not update event favorites" }, 500);
  }
});
