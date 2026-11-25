import { NextResponse } from "next/server";
import { createClient as createAdminClient } from "@supabase/supabase-js";
import { requireAdminUser } from "@/lib/admin-access";
import { updatePublishedResidentProfile } from "@/lib/webflow-api";

const SHOW_TYPES = new Set(["Recorded", "Live"]);

function optionalText(value: unknown, maximumLength: number) {
  if (typeof value !== "string") return { error: true as const, value: null };
  const normalized = value.trim();
  if (normalized.length > maximumLength) return { error: true as const, value: null };
  return { error: false as const, value: normalized || null };
}

export async function PATCH(request: Request) {
  const authorization = await requireAdminUser();
  if (authorization.response) return authorization.response;

  const payload = (await request.json()) as Record<string, unknown>;
  if (typeof payload.profileId !== "string" || !SHOW_TYPES.has(String(payload.showType))) {
    return NextResponse.json({ error: "Invalid resident profile update." }, { status: 400 });
  }

  const radioShow = optionalText(payload.radioShow, 160);
  const city = optionalText(payload.city, 120);
  const about = optionalText(payload.about, 5000);
  const followLink = optionalText(payload.followLink, 2048);
  if (radioShow.error || city.error || about.error || followLink.error || typeof payload.sharing !== "boolean") {
    return NextResponse.json({ error: "Invalid resident profile update." }, { status: 400 });
  }

  if (followLink.value) {
    try {
      const url = new URL(followLink.value);
      if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("Unsupported protocol");
    } catch {
      return NextResponse.json({ error: "Follow link must be a valid HTTP or HTTPS URL." }, { status: 400 });
    }
  }

  const supabase = createAdminClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
  );
  const { data: membership, error: membershipError } = await supabase
    .from("resident_profile_memberships")
    .select("resident_profile_id")
    .eq("profile_id", payload.profileId)
    .maybeSingle();

  if (membershipError) return NextResponse.json({ error: membershipError.message }, { status: 500 });
  if (!membership?.resident_profile_id) {
    return NextResponse.json({ error: "The resident profile must be provisioned before it can be changed." }, { status: 404 });
  }

  const { data, error } = await supabase
    .from("resident_profiles")
    .update({
      radio_show: radioShow.value,
      city: city.value,
      show_type: payload.showType,
      roles: payload.sharing ? ["production", "sharing"] : ["production"],
      about: about.value,
      follow_link: followLink.value,
      webflow_sync_status: "pending",
      webflow_sync_error: null,
    })
    .eq("id", membership.resident_profile_id)
    .select("id,radio_show,city,show_type,roles,about,follow_link,webflow_item_id")
    .maybeSingle();

  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  if (!data) {
    return NextResponse.json({ error: "The resident profile must be provisioned before it can be changed." }, { status: 404 });
  }

  let webflowSync: "synced" | "failed" | "skipped" = "skipped";
  if (data.webflow_item_id) {
    try {
      await updatePublishedResidentProfile({
        itemId: data.webflow_item_id,
        radioShow: data.radio_show,
        city: data.city,
        about: data.about,
        followLink: data.follow_link,
      });
      webflowSync = "synced";
      const { error: syncStatusError } = await supabase
        .from("resident_profiles")
        .update({
          webflow_sync_status: "synced",
          webflow_last_synced_at: new Date().toISOString(),
          webflow_sync_error: null,
        })
        .eq("id", data.id);
      if (syncStatusError) console.error("Webflow published but resident sync status could not be updated:", syncStatusError);
    } catch (syncError) {
      const syncMessage = syncError instanceof Error ? syncError.message : "Unknown Webflow sync error";
      await supabase
        .from("resident_profiles")
        .update({ webflow_sync_status: "failed", webflow_sync_error: syncMessage })
        .eq("id", data.id);
      webflowSync = "failed";
    }
  }

  return NextResponse.json({
    radioShow: data.radio_show,
    city: data.city,
    showType: data.show_type,
    roles: data.roles,
    about: data.about,
    followLink: data.follow_link,
    webflowSync,
  });
}
