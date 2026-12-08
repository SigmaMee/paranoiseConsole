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

export async function GET(request: Request) {
  const url = new URL(request.url);
  const showStart = url.searchParams.get("showStart")?.trim() || "";
  if (!showStart) return new NextResponse(null, { status: 404 });

  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user?.email) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { data: episode, error } = await supabase
    .from("episodes")
    .select("image_object_key")
    .ilike("producer_email", getProducerEmail(user))
    .eq("show_start_at", showStart)
    .maybeSingle();

  if (error || !episode?.image_object_key) {
    return new NextResponse(null, { status: 404 });
  }

  try {
    const object = await r2.send(new GetObjectCommand({
      Bucket: process.env.R2_BUCKET_NAME!,
      Key: `${episode.image_object_key}.source`,
    }));
    if (!object.Body) return new NextResponse(null, { status: 404 });

    return new NextResponse(object.Body.transformToWebStream(), {
      status: 200,
      headers: {
        "Cache-Control": "private, no-store",
        "Content-Type": object.ContentType || "application/octet-stream",
        ...(object.ContentLength ? { "Content-Length": String(object.ContentLength) } : {}),
      },
    });
  } catch {
    return new NextResponse(null, { status: 404 });
  }
}
