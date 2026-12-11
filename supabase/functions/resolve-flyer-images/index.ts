import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

const OWNER_USER_ID = "e596fdb9-5827-438a-a01a-f452822ad757";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function serviceClient() {
  const url = Deno.env.get("SUPABASE_URL");
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !key) throw new Error("Supabase service credentials unavailable.");
  return createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

async function callerIdentity(req: Request) {
  const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
  if (token && serviceKey && token === serviceKey) {
    return { isService: true, userId: null as string | null };
  }
  if (!token) return { isService: false, userId: null as string | null };

  const url = Deno.env.get("SUPABASE_URL");
  const anon = Deno.env.get("SUPABASE_ANON_KEY");
  if (!url || !anon) return { isService: false, userId: null as string | null };

  const authClient = createClient(url, anon, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data, error } = await authClient.auth.getUser(token);
  if (error || !data.user) return { isService: false, userId: null as string | null };
  return { isService: false, userId: data.user.id };
}

async function purgeBucketBatch(
  supabase: ReturnType<typeof serviceClient>,
  bucket: "product-images" | "flyers",
  maxFiles: number,
  beforeIso: string | null,
) {
  const keepPaths = new Set<string>();
  if (bucket === "flyers") {
    const { data: activeJobs } = await supabase
      .from("flyer_import_jobs")
      .select("source_file_path,source_files")
      .in("status", ["queued", "processing", "refining"]);
    for (const job of activeJobs ?? []) {
      const main = String((job as any)?.source_file_path ?? "").trim();
      if (main) keepPaths.add(main);
      const files = (job as any)?.source_files;
      if (Array.isArray(files)) {
        for (const entry of files) {
          const p = String(entry?.path ?? "").trim();
          if (p) keepPaths.add(p);
        }
      }
    }
  }

  const targets: string[] = [];
  let hitLimit = false;

  async function walk(prefix: string) {
    if (hitLimit) return;
    let offset = 0;
    while (!hitLimit) {
      const { data: entries, error } = await supabase.storage
        .from(bucket)
        .list(prefix, { limit: 1000, offset });
      if (error) throw new Error(`Storage list(${bucket}/${prefix}): ${error.message}`);
      if (!Array.isArray(entries) || entries.length === 0) break;

      for (const entry of entries) {
        const name = String(entry?.name ?? "").trim();
        if (!name) continue;
        const fullPath = prefix ? `${prefix}/${name}` : name;
        if (!entry?.id) {
          await walk(fullPath);
          if (hitLimit) break;
        } else {
          const createdAt = String(entry?.created_at ?? entry?.updated_at ?? "");
          const beforeOk = !beforeIso || !createdAt || createdAt < beforeIso;
          if (beforeOk && !keepPaths.has(fullPath)) {
            targets.push(fullPath);
            if (targets.length >= maxFiles) {
              hitLimit = true;
              break;
            }
          }
        }
      }

      if (entries.length < 1000) break;
      offset += entries.length;
    }
  }

  await walk("");

  let removed = 0;
  for (let i = 0; i < targets.length; i += 100) {
    const chunk = targets.slice(i, i + 100);
    const { error: removeError } = await supabase.storage.from(bucket).remove(chunk);
    if (removeError) {
      throw new Error(`Storage remove(${bucket}): ${removeError.message}`);
    }
    removed += chunk.length;
  }

  return {
    bucket,
    matched: targets.length,
    removed,
    has_more: hitLimit,
  };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json(405, { error: "METHOD_NOT_ALLOWED" });

  try {
    const caller = await callerIdentity(req);
    if (!caller.isService && !caller.userId) {
      return json(401, { error: "UNAUTHORIZED" });
    }

    const body = await req.json().catch(() => ({}));
    const action = String(body?.action ?? "").trim();

    if (action === "purge_legacy_storage") {
      if (!caller.isService && caller.userId !== OWNER_USER_ID) {
        return json(403, { error: "FORBIDDEN" });
      }
      const bucket = String(body?.bucket ?? "product-images").trim();
      if (bucket !== "product-images" && bucket !== "flyers") {
        return json(400, { error: "INVALID_BUCKET" });
      }
      const maxFiles = Math.min(Math.max(Number(body?.max_files) || 1500, 100), 3000);
      const beforeIso =
        typeof body?.before_iso === "string" && body.before_iso.trim()
          ? body.before_iso.trim()
          : null;

      const supabase = serviceClient();
      const result = await purgeBucketBatch(supabase, bucket, maxFiles, beforeIso);
      return json(200, { ok: true, ...result });
    }

    const flyerId = String(body?.flyer_id ?? "").trim();
    let filesRemoved = 0;
    if (flyerId) {
      const supabase = serviceClient();
      const { data: flyer } = await supabase
        .from("flyers")
        .select("id,user_id,source_file_path,source_files")
        .eq("id", flyerId)
        .maybeSingle();

      if (flyer && (caller.isService || caller.userId === flyer.user_id)) {
        const paths = Array.from(
          new Set(
            [
              flyer.source_file_path,
              ...(Array.isArray(flyer.source_files)
                ? flyer.source_files.map((entry: any) => entry?.path)
                : []),
            ]
              .map((value) => String(value ?? "").trim())
              .filter(Boolean),
          ),
        );

        for (let i = 0; i < paths.length; i += 100) {
          const chunk = paths.slice(i, i + 100);
          const { error: removeError } = await supabase.storage.from("flyers").remove(chunk);
          if (!removeError) filesRemoved += chunk.length;
        }
      }
    }

    return json(200, {
      ok: true,
      disabled: true,
      reason: "storage_optimization_svg_mode",
      flyer_id: flyerId || null,
      files_removed: filesRemoved,
    });
  } catch (error) {
    console.error("resolve-flyer-images", error);
    return json(500, {
      error: "IMAGE_RESOLUTION_FAILED",
      detail: error instanceof Error ? error.message : String(error),
    });
  }
});
