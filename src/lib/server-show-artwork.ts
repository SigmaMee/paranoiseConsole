import { readFile } from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import { formatInTimeZone } from "date-fns-tz";
import { ARTWORK_LABEL_CONFIG, ARTWORK_LABEL_LAYOUT } from "@/lib/artwork-label-config";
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

function fittedTextAttributes(value: string, fontSize: number, availableWidth: number) {
  return estimatedTextWidth(value, fontSize) > availableWidth
    ? ` textLength="${availableWidth}" lengthAdjust="spacingAndGlyphs"`
    : "";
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
  const { border, bodyHeight, cityHeight, contentInset, headerHeight, height: tagHeight,
    logoHeight, logoWidth, width: tagWidth } = ARTWORK_LABEL_LAYOUT;
  const cityWidth = Math.ceil(estimatedTextWidth(city, ARTWORK_LABEL_CONFIG.cityFontSize) + 16);
  const headerDividerY = headerHeight - ARTWORK_LABEL_LAYOUT.dividerHeight;
  const footerDividerY = headerHeight + bodyHeight;
  const mainTextWidth = tagWidth - contentInset * 2;
  const footerTextWidth = tagWidth - ARTWORK_LABEL_CONFIG.footerPadding * 2;
  const firstMainBaseline = 122;
  const secondMainBaseline = firstMainBaseline + ARTWORK_LABEL_CONFIG.mainFontSize * 1.3;
  const footerBaseline = footerDividerY + ARTWORK_LABEL_LAYOUT.dividerHeight
    + ARTWORK_LABEL_CONFIG.footerPadding + ARTWORK_LABEL_CONFIG.metaFontSize * 0.8;
  const tag = Buffer.from(`<svg width="${tagWidth}" height="${tagHeight}" xmlns="http://www.w3.org/2000/svg">
    <style>@font-face{font-family:favorit;src:url('data:font/otf;base64,${font.toString("base64")}')} text{font-family:favorit,Arial,sans-serif;font-weight:500}</style>
    <rect x="${border / 2}" y="${border / 2}" width="${tagWidth - border}" height="${tagHeight - border}" fill="${theme.background}" stroke="${theme.foreground}" stroke-width="${border}"/>
    <rect x="0" y="${headerDividerY}" width="${tagWidth}" height="${ARTWORK_LABEL_LAYOUT.dividerHeight}" fill="${theme.foreground}"/>
    <rect x="0" y="${footerDividerY}" width="${tagWidth}" height="${ARTWORK_LABEL_LAYOUT.dividerHeight}" fill="${theme.foreground}"/>
    <image href="data:image/png;base64,${logo.toString("base64")}" x="${contentInset}" y="${(headerDividerY - logoHeight) / 2}" width="${logoWidth}" height="${logoHeight}" preserveAspectRatio="xMinYMid meet"/>
    <rect x="${tagWidth - cityWidth - contentInset}" y="${(headerDividerY - cityHeight) / 2}" width="${cityWidth}" height="${cityHeight}" fill="${theme.foreground}"/>
    <text x="${tagWidth - cityWidth / 2 - contentInset}" y="42" text-anchor="middle" font-size="${ARTWORK_LABEL_CONFIG.cityFontSize}" fill="${theme.background}">${xml(city)}</text>
    <text x="${contentInset}" y="${firstMainBaseline}" font-size="${ARTWORK_LABEL_CONFIG.mainFontSize}" fill="${theme.foreground}"${fittedTextAttributes(producer, ARTWORK_LABEL_CONFIG.mainFontSize, mainTextWidth)}>${xml(producer)}</text>
    <text x="${contentInset}" y="${secondMainBaseline}" font-size="${ARTWORK_LABEL_CONFIG.mainFontSize}" fill="${theme.foreground}"${fittedTextAttributes(radioShow, ARTWORK_LABEL_CONFIG.mainFontSize, mainTextWidth)}>${xml(radioShow)}</text>
    <text x="${ARTWORK_LABEL_CONFIG.footerPadding}" y="${footerBaseline}" font-size="${ARTWORK_LABEL_CONFIG.metaFontSize}" fill="${theme.foreground}"${fittedTextAttributes(dateTime, ARTWORK_LABEL_CONFIG.metaFontSize, footerTextWidth)}>${xml(dateTime)}</text>
  </svg>`);
  return sharp(source).rotate().resize(1080, 1080, { fit: "cover", position: "centre" })
    .composite([{ input: tag, left: ARTWORK_LABEL_CONFIG.x, top: ARTWORK_LABEL_CONFIG.y }])
    .jpeg({ quality: 94 }).toBuffer();
}
