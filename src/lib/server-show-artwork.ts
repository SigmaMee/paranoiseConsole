import { readFile } from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import { formatInTimeZone } from "date-fns-tz";
import type { ShowArtworkDetails } from "@/lib/show-artwork";

const themes = [
  { background: "#4ec5ec", foreground: "#25282c", logo: "logo-stamp-black.png" },
  { background: "#ff6500", foreground: "#25282c", logo: "logo-stamp-black.png" },
  { background: "#f5f5f2", foreground: "#25282c", logo: "logo-stamp-black.png" },
  { background: "#25282c", foreground: "#f5f5f2", logo: "logo-stamp-white.png" },
] as const;

function xml(value: string) {
  return value.replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[character]!);
}

function uppercase(value: string) {
  return value.trim().toUpperCase();
}

function estimatedTextWidth(value: string, fontSize: number) {
  return Array.from(value).reduce((width, character) => {
    if (/[I1.,:;'|!]/.test(character)) return width + fontSize * 0.3;
    if (/[MW@%&]/.test(character)) return width + fontSize * 0.86;
    if (character === " ") return width + fontSize * 0.32;
    return width + fontSize * 0.56;
  }, 0);
}

function footer(details: ShowArtworkDetails) {
  if (!details.startsAt) return "PARANOISE RADIO";
  const start = new Date(details.startsAt);
  if (Number.isNaN(start.getTime())) return "PARANOISE RADIO";
  const end = details.endsAt ? new Date(details.endsAt) : null;
  return `${formatInTimeZone(start, "Europe/Athens", "dd/MM/yy HH:mm")}${end && !Number.isNaN(end.getTime()) ? ` - ${formatInTimeZone(end, "Europe/Athens", "HH:mm")}` : ""} (GR)`;
}

export async function createServerShowArtwork(source: Buffer, details: ShowArtworkDetails, themeIndex: number) {
  const theme = themes[Math.abs(themeIndex) % themes.length];
  const [logo, font] = await Promise.all([
    readFile(path.join(process.cwd(), "public", "branding", theme.logo)),
    readFile(path.join(process.cwd(), "public", "fonts", "favoritpro", "616c099757e0cd05b044bae9_FavoritPro-Medium.otf")),
  ]);
  const producer = uppercase(details.producerName);
  const radioShow = uppercase(details.radioShow);
  const city = uppercase(details.city);
  const dateTime = footer(details);
  const cityWidth = Math.ceil(estimatedTextWidth(city, 24.2) + 16);
  const headerWidth = 12 + 172 + 12 + cityWidth + 12;
  const contentWidth = Math.ceil(Math.max(
    estimatedTextWidth(producer, 39.6),
    estimatedTextWidth(radioShow, 39.6),
    estimatedTextWidth(dateTime, 26.4),
  ) + 24);
  const tagWidth = Math.min(1000, Math.max(360, headerWidth, contentWidth));
  const tagHeight = 236;
  const tag = Buffer.from(`<svg width="${tagWidth}" height="${tagHeight}" xmlns="http://www.w3.org/2000/svg">
    <style>@font-face{font-family:favorit;src:url('data:font/otf;base64,${font.toString("base64")}')} text{font-family:favorit,Arial,sans-serif;font-weight:500}</style>
    <rect x="2" y="2" width="${tagWidth - 4}" height="${tagHeight - 4}" fill="${theme.background}" stroke="${theme.foreground}" stroke-width="4"/>
    <line x1="0" y1="68" x2="${tagWidth}" y2="68" stroke="${theme.foreground}" stroke-width="4"/>
    <line x1="0" y1="186" x2="${tagWidth}" y2="186" stroke="${theme.foreground}" stroke-width="4"/>
    <image href="data:image/png;base64,${logo.toString("base64")}" x="12" y="13" width="172" height="42" preserveAspectRatio="xMinYMid meet"/>
    <rect x="${tagWidth - cityWidth - 12}" y="15" width="${cityWidth}" height="38" fill="${theme.foreground}"/>
    <text x="${tagWidth - cityWidth / 2 - 12}" y="42" text-anchor="middle" font-size="24.2" fill="${theme.background}">${xml(city)}</text>
    <text x="12" y="119" font-size="39.6" fill="${theme.foreground}">${xml(producer)}</text>
    <text x="12" y="166" font-size="39.6" fill="${theme.foreground}">${xml(radioShow)}</text>
    <text x="12" y="222" font-size="26.4" fill="${theme.foreground}">${xml(dateTime)}</text>
  </svg>`);
  return sharp(source).rotate().resize(1080, 1080, { fit: "cover", position: "centre" })
    .composite([{ input: tag, left: 1080 - 40 - tagWidth, top: 1080 - 40 - tagHeight }])
    .jpeg({ quality: 94 }).toBuffer();
}
