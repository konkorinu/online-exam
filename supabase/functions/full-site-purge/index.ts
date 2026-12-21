import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: cors });

async function emptyAndDeleteBucket(admin: ReturnType<typeof createClient>, bucketName: string) {
  const queue = [""];
  const visited = new Set<string>();
  const files: string[] = [];

  while (queue.length) {
    const prefix = queue.shift()!;
    if (visited.has(prefix)) continue;
    visited.add(prefix);
    for (let offset = 0; ; offset += 1000) {
      const { data, error } = await admin.storage.from(bucketName).list(prefix, {
        limit: 1000,
        offset,
        sortBy: { column: "name", order: "asc" },
      });
      if (error) throw new Error("Storage listing failed for " + bucketName + ": " + error.message);
      const entries = data || [];
      for (const entry of entries) {
        const path = prefix ? prefix + "/" + entry.name : entry.name;
        if (entry.id == null) queue.push(path);
        else files.push(path);
      }
      if (entries.length < 1000) break;
    }
  }

  for (let i = 0; i < files.length; i += 100) {
    const { error } = await admin.storage.from(bucketName).remove(files.slice(i, i + 100));
    if (error) throw new Error("Storage deletion failed for " + bucketName + ": " + error.message);
  }

  const { error: bucketError } = await admin.storage.deleteBucket(bucketName);
  if (bucketError) throw new Error("Bucket deletion failed for " + bucketName + ": " + bucketError.message);
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  const url = Deno.env.get("SUPABASE_URL");
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  if (!url || !anonKey || !serviceKey) return json({ error: "Server configuration is incomplete" }, 500);
  if (!token) return json({ error: "Authentication required" }, 401);

  try {
    const auth = createClient(url, anonKey, { auth: { persistSession: false, autoRefreshToken: false } });
    const { data: authData, error: authError } = await auth.auth.getUser(token);
    if (authError || !authData.user) return json({ error: "Invalid session" }, 401);

    const admin = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
    const { data: profile, error: profileError } = await admin
      .from("profiles").select("role").eq("id", authData.user.id).maybeSingle();
    if (profileError || profile?.role !== "admin") return json({ error: "Admin permission required" }, 403);

    const body = await req.json().catch(() => ({}));
    const action = body?.action;

    if (action === "confirm_payment") {
      const confirmedAt = new Date().toISOString();
      const { error: timestampError } = await admin.from("app_settings").upsert([
        { key: "purge_payment_confirmed_at", value: confirmedAt },
        { key: "purge_payment_confirmed_by", value: authData.user.id },
      ], { onConflict: "key" });
      if (timestampError) return json({ error: "Could not record payment confirmation" }, 500);
      return json({ success: true, confirmed_at: confirmedAt, wait_seconds: 300 });
    }

    if (action !== "execute") return json({ error: "Unsupported action" }, 400);

    const { data: settings, error: settingsError } = await admin
      .from("app_settings").select("key,value")
      .in("key", ["purge_payment_confirmed_at", "purge_payment_confirmed_by"]);
    if (settingsError) return json({ error: "Could not verify the confirmation timer" }, 500);
    const values = Object.fromEntries((settings || []).map((item) => [item.key, item.value]));
    const confirmedAt = Date.parse(values.purge_payment_confirmed_at || "");
    if (values.purge_payment_confirmed_by !== authData.user.id || !Number.isFinite(confirmedAt)) {
      return json({ error: "Payment confirmation is required" }, 403);
    }
    const remaining = Math.ceil((confirmedAt + 300000 - Date.now()) / 1000);
    if (remaining > 0) return json({ error: "The confirmation period has not elapsed", remaining_seconds: remaining }, 429);

    const setLock = async (value: string) => {
      const { error } = await admin.from("app_settings").upsert({ key: "site_locked", value }, { onConflict: "key" });
      if (error) throw error;
    };

    try {
      await setLock("true");
      const { data: buckets, error: bucketListError } = await admin.storage.listBuckets();
      if (bucketListError) throw new Error("Could not list Storage buckets: " + bucketListError.message);
      for (const bucket of buckets || []) await emptyAndDeleteBucket(admin, bucket.name);

      const { data: purgeResult, error: purgeError } = await admin.rpc("purge_all_site_data");
      if (purgeError) throw new Error("Database purge failed: " + purgeError.message);
      if (!purgeResult?.success) throw new Error("Database purge did not confirm success");

      return json({ success: true, site_locked: true, deleted_auth_accounts: purgeResult.deleted_auth_users ?? null });
    } catch (error) {
      // If storage cleanup or the database transaction fails, unlock the app
      // so the authenticated administrator can retry; no false memorial screen.
      try { await setLock("false"); } catch (_) {}
      console.error("full-site-purge failed", error);
      return json({ error: "Full deletion did not finish. The site was unlocked for a retry." }, 500);
    }
  } catch (error) {
    console.error("full-site-purge request failed", error);
    return json({ error: "Unexpected server error" }, 500);
  }
});
