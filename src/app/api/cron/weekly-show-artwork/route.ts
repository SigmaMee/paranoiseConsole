import { NextResponse } from "next/server";
import { generateWeeklyShowArtwork, isWeeklyArtworkRunTime } from "@/lib/weekly-show-artwork";

export const runtime = "nodejs";
export const maxDuration = 300;

export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET?.trim();
  if (!secret || request.headers.get("authorization") !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const now = new Date();
  const manualLocalRun = process.env.NODE_ENV === "development"
    && new URL(request.url).searchParams.get("manual") === "1";
  if (!manualLocalRun && !isWeeklyArtworkRunTime(now)) {
    return NextResponse.json({ skipped: true, reason: "outside-scheduled-hour" });
  }
  const skipDrive = manualLocalRun && new URL(request.url).searchParams.get("skipDrive") === "1";
  const replacePlaceholders = manualLocalRun
    && new URL(request.url).searchParams.get("replacePlaceholders") === "1";
  const report = await generateWeeklyShowArtwork(now, { skipDrive, replacePlaceholders });
  return NextResponse.json(report, { status: report.results.some((result) => result.status === "failed") ? 207 : 200 });
}
