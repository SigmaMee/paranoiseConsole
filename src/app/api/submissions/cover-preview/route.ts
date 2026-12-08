import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { NextResponse } from "next/server";
import { getProducerEmail } from "@/lib/producer-identity";
import { createClient } from "@/lib/supabase/server";

export const runtime = "nodejs";

const r2 = new S3Client({
  region: "auto",
  endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  credentials: {
    accessKeyId: process.env.R2_ACCESS_KEY_ID!,
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY!,
  },
  requestChecksumCalculation: "WHEN_REQUIRED",
  responseChecksumValidation: "WHEN_REQUIRED",
});

function toAiringDateIso(showStart: string) {
  const directMatch = showStart.match(/^(\d{4}-\d{2}-\d{2})/);
  if (directMatch) return directMatch[1];

  const parsed = new Date(showStart);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString().slice(0, 10);
}

export async function GET(request: Request) {
  const url = new URL(request.url);
  const showStart = url.searchParams.get("showStart")?.trim() || "";
  const airingDate = showStart ? toAiringDateIso(showStart) : null;
  if (!airingDate) return new NextResponse(null, { status: 404 });

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user?.email) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const producerEmail = getProducerEmail(user);
  const { data: episode, error: episodeError } = await supabase
    .from("episodes")
    .select("image_object_key")
    .ilike("producer_email", producerEmail)
    .eq("show_start_at", showStart)
    .maybeSingle();

  if (episodeError && !episodeError.message.toLowerCase().includes('relation "episodes"')) {
    return NextResponse.json({ error: "Artwork preview could not be loaded." }, { status: 500 });
  }

  let objectKey = typeof episode?.image_object_key === "string" ? episode.image_object_key.trim() : "";

  if (!objectKey) {
    const baseSelection = "image_object_key" as const;
    const { data: exactRows, error: exactError } = await supabase
      .from("submissions")
      .select(baseSelection)
      .eq("show_start_at", showStart)
      .ilike("producer_email", producerEmail)
      .order("created_at", { ascending: false })
      .limit(20);

    if (exactError) {
      return NextResponse.json({ error: "Artwork preview could not be loaded." }, { status: 500 });
    }

    objectKey = exactRows?.find((row) => typeof row.image_object_key === "string" && row.image_object_key.trim())
      ?.image_object_key?.trim() || "";

    if (!objectKey) {
      const { data: fallbackRows, error: fallbackError } = await supabase
        .from("submissions")
        .select(baseSelection)
        .eq("airing_date", airingDate)
        .ilike("producer_email", producerEmail)
        .order("created_at", { ascending: false })
        .limit(20);

      if (fallbackError) {
        return NextResponse.json({ error: "Artwork preview could not be loaded." }, { status: 500 });
      }

      objectKey = fallbackRows
        ?.find((row) => typeof row.image_object_key === "string" && row.image_object_key.trim())
        ?.image_object_key?.trim() || "";
    }
  }

  if (!objectKey) return new NextResponse(null, { status: 404 });

  try {
    const object = await r2.send(new GetObjectCommand({
      Bucket: process.env.R2_BUCKET_NAME!,
      Key: objectKey,
    }));
    if (!object.Body) return new NextResponse(null, { status: 404 });

    return new NextResponse(object.Body.transformToWebStream(), {
      status: 200,
      headers: {
        "Cache-Control": "private, no-store",
        "Content-Type": object.ContentType || "image/jpeg",
        ...(object.Metadata?.["artwork-theme"]
          ? { "X-Artwork-Theme": object.Metadata["artwork-theme"] }
          : {}),
        ...(object.ContentLength ? { "Content-Length": String(object.ContentLength) } : {}),
      },
    });
  } catch {
    return new NextResponse(null, { status: 404 });
  }
}
