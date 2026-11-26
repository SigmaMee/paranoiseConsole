import { DeleteObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { createClient } from "@supabase/supabase-js";
import { deleteDriveFile } from "@/lib/submission-routing";

function required(name: string) {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

function admin() {
  return createClient(required("NEXT_PUBLIC_SUPABASE_URL"), required("SUPABASE_SERVICE_ROLE_KEY"));
}

function r2() {
  return new S3Client({
    region: "auto",
    endpoint: `https://${required("R2_ACCOUNT_ID")}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId: required("R2_ACCESS_KEY_ID"), secretAccessKey: required("R2_SECRET_ACCESS_KEY") },
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
  });
}

export async function removeSharingArtworkPlaceholder(producerEmail: string, showStartAt: string) {
  const database = admin();
  const { data, error } = await database.from("submissions")
    .select("id,image_object_key,sharing_placeholder_drive_file_id")
    .eq("sharing_placeholder", true)
    .ilike("producer_email", producerEmail)
    .eq("show_start_at", showStartAt);
  if (error) throw new Error(`Could not find sharing artwork placeholder: ${error.message}`);

  for (const row of data || []) {
    if (row.image_object_key) {
      await r2().send(new DeleteObjectCommand({ Bucket: required("R2_BUCKET_NAME"), Key: row.image_object_key }));
    }
    if (row.sharing_placeholder_drive_file_id) {
      await deleteDriveFile(row.sharing_placeholder_drive_file_id);
    }
    const { error: deleteError } = await database.from("submissions").delete().eq("id", row.id).eq("sharing_placeholder", true);
    if (deleteError) throw new Error(`Could not remove sharing artwork placeholder: ${deleteError.message}`);
  }
}
