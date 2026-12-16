import { readFile } from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import { formatInTimeZone } from "date-fns-tz";
import { ARTWORK_LABEL_CONFIG, ARTWORK_LABEL_LAYOUT } from "@/lib/artwork-label-config";
import { hasDistinctRadioShow, type ShowArtworkDetails } from "@/lib/show-artwork";

const themes = [
  { background: "#4ec5ec", foreground: "#25282c", logo: "logo-stamp-black.png" },
  { background: "#ff6500", foreground: "#25282c", logo: "logo-stamp-black.png" },
  { background: "#f5f5f2", foreground: "#25282c", logo: "logo-stamp-black.png" },
  { background: "#25282c", foreground: "#f5f5f2", logo: "logo-stamp-white.png" },
] as const;

function uppercase(value: string) {
  return value.trim().toUpperCase();
}

function pango(value: string) {
  return value.replace(/[&<>]/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[character]!);
}

async function renderText(value: string, fontSize: number, color: string, fontPath: string, maxWidth: number) {
  const rendered = await sharp({
    text: {
      text: `<span foreground="${color}">${pango(value)}</span>`,
      font: `Favorit Pro Medium ${fontSize}`,
      fontfile: fontPath,
      rgba: true,
      dpi: 72,
    },
  }).png().toBuffer({ resolveWithObject: true });
  if (rendered.info.width <= maxWidth) {
    return { input: rendered.data, width: rendered.info.width, height: rendered.info.height };
  }
  const width = Math.floor(maxWidth);
  const height = Math.max(1, Math.round(rendered.info.height * width / rendered.info.width));
  return {
    input: await sharp(rendered.data).resize(width, height, { fit: "fill" }).png().toBuffer(),
    width,
    height,
  };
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
  const fontPath = path.join(process.cwd(), "public", "fonts", "favoritpro", "616c099757e0cd05b044bae9_FavoritPro-Medium.otf");
  const logo = await readFile(path.join(process.cwd(), "public", "branding", theme.logo));
  const producer = uppercase(details.producerName);
  const radioShow = uppercase(details.radioShow);
  const showRadioShow = hasDistinctRadioShow(producer, radioShow);
  const city = uppercase(details.city);
  const dateTime = footer(details);
  const { border, bodyHeight: twoLineBodyHeight, cityHeight, contentInset, headerHeight,
    logoHeight, logoWidth, width: tagWidth } = ARTWORK_LABEL_LAYOUT;
  const bodyHeight = showRadioShow ? twoLineBodyHeight : ARTWORK_LABEL_LAYOUT.singleLineBodyHeight;
  const tagHeight = ARTWORK_LABEL_LAYOUT.height - twoLineBodyHeight + bodyHeight;
  const mainTextWidth = tagWidth - contentInset * 2;
  const footerTextWidth = tagWidth - ARTWORK_LABEL_CONFIG.footerPadding * 2;
  const [producerText, showText, cityText, footerText] = await Promise.all([
    renderText(producer, ARTWORK_LABEL_CONFIG.mainFontSize, theme.foreground, fontPath, mainTextWidth),
    renderText(radioShow, ARTWORK_LABEL_CONFIG.mainFontSize, theme.foreground, fontPath, mainTextWidth),
    renderText(city, ARTWORK_LABEL_CONFIG.cityFontSize, theme.background, fontPath, tagWidth / 2),
    renderText(dateTime, ARTWORK_LABEL_CONFIG.metaFontSize, theme.foreground, fontPath, footerTextWidth),
  ]);
  const cityWidth = Math.ceil(cityText.width + 16);
  const headerDividerY = headerHeight - ARTWORK_LABEL_LAYOUT.dividerHeight;
  const footerDividerY = headerHeight + bodyHeight;
  const lineGap = Math.max(0, ARTWORK_LABEL_CONFIG.mainFontSize * 1.3 - producerText.height);
  const bodyTextHeight = producerText.height + (showRadioShow ? lineGap + showText.height : 0);
  const producerTop = Math.round(headerHeight + (bodyHeight - bodyTextHeight) / 2);
  const showTop = Math.round(producerTop + producerText.height + lineGap);
  const footerTop = Math.round(footerDividerY + ARTWORK_LABEL_LAYOUT.dividerHeight + ARTWORK_LABEL_CONFIG.footerPadding);
  const cityLeft = Math.round(tagWidth - cityWidth - contentInset);
  const cityTop = Math.round((headerDividerY - cityHeight) / 2);
  const tag = Buffer.from(`<svg width="${tagWidth}" height="${tagHeight}" xmlns="http://www.w3.org/2000/svg">
    <rect x="${border / 2}" y="${border / 2}" width="${tagWidth - border}" height="${tagHeight - border}" fill="${theme.background}" stroke="${theme.foreground}" stroke-width="${border}"/>
    <rect x="0" y="${headerDividerY}" width="${tagWidth}" height="${ARTWORK_LABEL_LAYOUT.dividerHeight}" fill="${theme.foreground}"/>
    <rect x="0" y="${footerDividerY}" width="${tagWidth}" height="${ARTWORK_LABEL_LAYOUT.dividerHeight}" fill="${theme.foreground}"/>
    <image href="data:image/png;base64,${logo.toString("base64")}" x="${contentInset}" y="${(headerDividerY - logoHeight) / 2}" width="${logoWidth}" height="${logoHeight}" preserveAspectRatio="xMinYMid meet"/>
    <rect x="${cityLeft}" y="${cityTop}" width="${cityWidth}" height="${cityHeight}" fill="${theme.foreground}"/>
  </svg>`);
  const label = await sharp(tag).composite([
    { input: producerText.input, left: contentInset, top: producerTop },
    ...(showRadioShow ? [{ input: showText.input, left: contentInset, top: showTop }] : []),
    { input: cityText.input, left: cityLeft + Math.round((cityWidth - cityText.width) / 2), top: cityTop + Math.round((cityHeight - cityText.height) / 2) },
    { input: footerText.input, left: ARTWORK_LABEL_CONFIG.footerPadding, top: footerTop },
  ]).png().toBuffer();
  return sharp(source).rotate().resize(1080, 1080, { fit: "cover", position: "centre" })
    .composite([{
      input: label,
      left: Math.round((1080 - tagWidth) / 2),
      top: ARTWORK_LABEL_CONFIG.y + ARTWORK_LABEL_LAYOUT.height - tagHeight,
    }])
    .jpeg({ quality: 94 }).toBuffer();
}
