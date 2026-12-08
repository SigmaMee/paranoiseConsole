import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { uploadToMixcloud } from "@/lib/mixcloud-api";
import { getSignedR2Url, deleteFromR2 } from "@/lib/r2-utils";

export const runtime = "nodejs";
export const maxDuration = 300;

export async function POST(request: Request) {
  try {
    const { submissionIds } = await request.json();
    if (!Array.isArray(submissionIds) || submissionIds.length === 0) {
      return NextResponse.json({ error: "No submissions selected." }, { status: 400 });
    }

    const supabase = await createClient();
    // Fetch submissions
    const { data: submissions, error } = await supabase
      .from("submissions")
      .select("id, producer_email, show_start_at, mixcloud, audio_filename, image_filename, image_object_key, airing_date")
      .in("id", submissionIds);

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    // Filter only ready submissions
    const readySubs = (submissions || []).filter((s) => s.mixcloud === "ready");
    if (readySubs.length === 0) {
      return NextResponse.json({ error: "No ready submissions to publish." }, { status: 400 });
    }

    // Mixcloud API publishing
    const results = [];
    for (const sub of readySubs) {
      try {
        // Generate signed R2 URLs (valid for 1 hour)
        const audioUrl = sub.audio_filename 
          ? await getSignedR2Url(sub.audio_filename)
          : undefined;
        const pictureUrl = sub.image_object_key
          ? await getSignedR2Url(sub.image_object_key)
          : undefined;
        
        const name = sub.airing_date ? `Show ${sub.airing_date}` : "Show";
        const episodeQuery = supabase
          .from("episodes")
          .select("description,tags,audio_submitted_at")
          .ilike("producer_email", sub.producer_email);
        const { data: episode, error: episodeError } = sub.show_start_at
          ? await episodeQuery.eq("show_start_at", sub.show_start_at).maybeSingle()
          : await episodeQuery.eq("airing_date", sub.airing_date).maybeSingle();
        if (episodeError) throw episodeError;
        if (!episode?.audio_submitted_at) {
          throw new Error("An episode without submitted audio cannot be published.");
        }
        const tags = Array.isArray(episode?.tags) ? episode.tags : [];
        const description = typeof episode?.description === "string" ? episode.description : "";

        if (!audioUrl) throw new Error("Missing audio file");

        const mixcloudRes = await uploadToMixcloud({
          audioUrl,
          name,
          tags,
          description,
          pictureUrl,
        });

        // Mark as published
        await supabase
          .from("submissions")
          .update({ mixcloud: "published" })
          .eq("id", sub.id);

        const { error: episodePublishError } = await supabase.rpc("mark_episode_published", {
          requested_producer_email: sub.producer_email,
          requested_show_start_at: sub.show_start_at,
          requested_airing_date: sub.airing_date,
        });
        if (episodePublishError) throw episodePublishError;

        if (sub.image_object_key) {
          try {
            await deleteFromR2(`${sub.image_object_key}.source`);
          } catch (err) {
            console.warn(`Failed to delete artwork source ${sub.image_object_key}.source from R2:`, err);
          }
        }

        // Delete files from R2 after successful upload
        if (sub.audio_filename) {
          try {
            await deleteFromR2(sub.audio_filename);
          } catch (err) {
            console.warn(`Failed to delete audio file ${sub.audio_filename} from R2:`, err);
          }
        }
        
        results.push({ id: sub.id, status: "published", mixcloud: mixcloudRes });
      } catch (err) {
        results.push({
          id: sub.id,
          status: "error",
          error: err instanceof Error ? err.message : "Unknown publishing error",
        });
      }
    }
    return NextResponse.json({ success: true, results });
  } catch {
    return NextResponse.json({ error: "Unexpected error." }, { status: 500 });
  }
}
