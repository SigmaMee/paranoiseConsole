import { NextResponse } from "next/server";
import { createClient as createAdminClient } from "@supabase/supabase-js";
import { requireAdminUser } from "@/lib/admin-access";
import { renameCentovaPlaylist } from "@/lib/centova-api";
import { renameProducerFtpFolder } from "@/lib/ftp-media";
import { renameFutureResidentCalendarEvents, restoreResidentCalendarEvents } from "@/lib/google-calendar";
import { isResidentSlug, toCanonicalResidentSlug } from "@/lib/resident-slug";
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

  const producerName = optionalText(payload.producerName, 160);
  const radioShow = optionalText(payload.radioShow, 160);
  const city = optionalText(payload.city, 120);
  const about = optionalText(payload.about, 5000);
  const followLink = optionalText(payload.followLink, 2048);
  if (producerName.error || !producerName.value || radioShow.error || city.error || about.error || followLink.error || typeof payload.sharing !== "boolean") {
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

  const { data: currentResident, error: residentError } = await supabase
    .from("resident_profiles")
    .select("id,profile_id,producer_name,slug,radio_show,city,show_type,roles,about,follow_link,webflow_item_id")
    .eq("id", membership.resident_profile_id)
    .maybeSingle();
  if (residentError) return NextResponse.json({ error: residentError.message }, { status: 500 });
  if (!currentResident) {
    return NextResponse.json({ error: "The resident profile must be provisioned before it can be changed." }, { status: 404 });
  }

  const nextSlug = toCanonicalResidentSlug(producerName.value);
  if (!isResidentSlug(nextSlug)) {
    return NextResponse.json({ error: "The resident name does not produce a valid slug." }, { status: 400 });
  }
  const currentSlug = String(currentResident.slug || "").trim();
  const isRename = producerName.value !== currentResident.producer_name || nextSlug !== currentSlug;

  const { data: linkedMemberships, error: linkedMembershipsError } = await supabase
    .from("resident_profile_memberships")
    .select("profile_id,profiles(id,producer_email,full_name,slug,ftp_folder_name,centova_playlist_name)")
    .eq("resident_profile_id", currentResident.id);
  if (linkedMembershipsError) return NextResponse.json({ error: linkedMembershipsError.message }, { status: 500 });
  const linkedProfiles = (linkedMemberships || []).flatMap((entry) => {
    const profile = Array.isArray(entry.profiles) ? entry.profiles[0] : entry.profiles;
    return profile ? [profile] : [];
  });
  const linkedProfileIds = linkedProfiles.map((profile) => String(profile.id));

  const routeNames = (key: "ftp_folder_name" | "centova_playlist_name") => Array.from(new Set(
    linkedProfiles.map((profile) => String(profile[key] || profile.slug || profile.full_name || "").trim()).filter(Boolean),
  ));
  const ftpRoutes = routeNames("ftp_folder_name");
  const centovaRoutes = routeNames("centova_playlist_name");
  if (isRename && (!currentSlug || ftpRoutes.length !== 1 || centovaRoutes.length !== 1)) {
    return NextResponse.json({
      error: "This resident does not have one consistent canonical slug, FTP folder, and Centova playlist to rename safely.",
    }, { status: 409 });
  }

  if (isRename) {
    const [{ data: residentSlugConflict }, { data: profileSlugConflicts }] = await Promise.all([
      supabase.from("resident_profiles").select("id").eq("slug", nextSlug).neq("id", currentResident.id).limit(1).maybeSingle(),
      supabase.from("profiles").select("id").eq("slug", nextSlug),
    ]);
    const conflictingProfile = (profileSlugConflicts || []).some((profile) => String(profile.id) !== String(currentResident.profile_id));
    if (residentSlugConflict || conflictingProfile) {
      return NextResponse.json({ error: `The slug "${nextSlug}" is already assigned to another resident.` }, { status: 409 });
    }
  }

  const residentEmails = new Set(linkedProfiles.map((profile) => String(profile.producer_email || "").trim().toLowerCase()).filter(Boolean));
  if (isRename) {
    for (let page = 1; ; page += 1) {
      const { data: authPage, error: authError } = await supabase.auth.admin.listUsers({ page, perPage: 1000 });
      if (authError) return NextResponse.json({ error: authError.message }, { status: 500 });
      for (const authUser of authPage.users) {
        const canonicalEmail = typeof authUser.app_metadata?.producer_email === "string"
          ? authUser.app_metadata.producer_email.trim().toLowerCase()
          : authUser.email?.trim().toLowerCase();
        if (canonicalEmail && residentEmails.has(canonicalEmail) && authUser.email) {
          residentEmails.add(authUser.email.trim().toLowerCase());
        }
      }
      if (authPage.users.length < 1000) break;
    }
  }

  let ftpRenamed = false;
  let centovaRenamed = false;
  let calendarSnapshots: Awaited<ReturnType<typeof renameFutureResidentCalendarEvents>> = [];
  let webflowRenamed = false;
  const rollbackRename = async () => {
    if (webflowRenamed && currentResident.webflow_item_id) {
      try {
        await updatePublishedResidentProfile({
          itemId: currentResident.webflow_item_id,
          name: currentResident.producer_name,
          slug: currentSlug,
          radioShow: currentResident.radio_show,
          city: currentResident.city,
          about: currentResident.about,
          followLink: currentResident.follow_link,
        });
      } catch (error) { console.error("Failed to roll back Webflow resident rename:", error); }
    }
    if (calendarSnapshots.length) await restoreResidentCalendarEvents(calendarSnapshots);
    if (centovaRenamed) {
      try { await renameCentovaPlaylist(nextSlug, centovaRoutes[0]); }
      catch (error) { console.error("Failed to roll back Centova resident rename:", error); }
    }
    if (ftpRenamed) {
      try { await renameProducerFtpFolder(nextSlug, ftpRoutes[0]); }
      catch (error) { console.error("Failed to roll back FTP resident rename:", error); }
    }
  };

  if (isRename) {
    try {
      await renameProducerFtpFolder(ftpRoutes[0], nextSlug);
      ftpRenamed = true;
      await renameCentovaPlaylist(centovaRoutes[0], nextSlug);
      centovaRenamed = true;
      calendarSnapshots = await renameFutureResidentCalendarEvents({
        residentEmails: Array.from(residentEmails),
        currentSlug,
        currentResidentName: currentResident.producer_name,
        nextSlug,
        nextResidentName: producerName.value,
      });
      if (currentResident.webflow_item_id) {
        await updatePublishedResidentProfile({
          itemId: currentResident.webflow_item_id,
          name: producerName.value,
          slug: nextSlug,
          radioShow: radioShow.value,
          city: city.value,
          about: about.value,
          followLink: followLink.value,
        });
        webflowRenamed = true;
      }
    } catch (error) {
      await rollbackRename();
      return NextResponse.json({
        error: error instanceof Error ? `Resident rename stopped: ${error.message}` : "Resident rename stopped.",
      }, { status: 502 });
    }
  }

  const { data, error } = await supabase
    .from("resident_profiles")
    .update({
      producer_name: producerName.value,
      slug: nextSlug,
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

  if (error) {
    if (isRename) await rollbackRename();
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
  if (!data) {
    if (isRename) await rollbackRename();
    return NextResponse.json({ error: "The resident profile must be provisioned before it can be changed." }, { status: 404 });
  }

  if (isRename && linkedProfileIds.length > 0) {
    const { error: routeUpdateError } = await supabase
      .from("profiles")
      .update({ ftp_folder_name: nextSlug, centova_playlist_name: nextSlug })
      .in("id", linkedProfileIds);
    const { error: slugUpdateError } = routeUpdateError || !currentResident.profile_id
      ? { error: routeUpdateError || new Error("The resident has no primary account for its canonical slug.") }
      : await supabase.from("profiles").update({ slug: nextSlug }).eq("id", currentResident.profile_id);
    const profileUpdateError = routeUpdateError || slugUpdateError;
    if (profileUpdateError) {
      for (const profile of linkedProfiles) {
        await supabase.from("profiles").update({
          slug: profile.slug,
          ftp_folder_name: profile.ftp_folder_name,
          centova_playlist_name: profile.centova_playlist_name,
        }).eq("id", profile.id);
      }
      await supabase.from("resident_profiles").update({
        producer_name: currentResident.producer_name,
        slug: currentResident.slug,
        radio_show: currentResident.radio_show,
        city: currentResident.city,
        show_type: currentResident.show_type,
        roles: currentResident.roles,
        about: currentResident.about,
        follow_link: currentResident.follow_link,
      }).eq("id", currentResident.id);
      await rollbackRename();
      return NextResponse.json({ error: `Resident rename could not be saved: ${profileUpdateError.message}` }, { status: 500 });
    }
  }

  let webflowSync: "synced" | "failed" | "skipped" = webflowRenamed ? "synced" : "skipped";
  if (webflowRenamed) {
    const { error: syncStatusError } = await supabase
      .from("resident_profiles")
      .update({
        webflow_sync_status: "synced",
        webflow_last_synced_at: new Date().toISOString(),
        webflow_sync_error: null,
      })
      .eq("id", data.id);
    if (syncStatusError) console.error("Webflow published but resident sync status could not be updated:", syncStatusError);
  }
  if (data.webflow_item_id && !webflowRenamed) {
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
    producerName: producerName.value,
    slug: nextSlug,
    radioShow: data.radio_show,
    city: data.city,
    showType: data.show_type,
    roles: data.roles,
    about: data.about,
    followLink: data.follow_link,
    webflowSync,
    renamedSystems: isRename ? {
      ftp: true,
      centova: true,
      calendarEvents: calendarSnapshots.length,
      webflow: Boolean(currentResident.webflow_item_id),
    } : null,
  });
}
