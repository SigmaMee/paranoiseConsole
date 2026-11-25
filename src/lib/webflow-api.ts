const WEBFLOW_API_BASE = "https://api.webflow.com/v2";

export const WEBFLOW_SITE_ID = process.env.WEBFLOW_SITE_ID || "6083f5777a8a723f8b5d9a6f";
export const WEBFLOW_RESIDENTS_COLLECTION_ID =
  process.env.WEBFLOW_RESIDENTS_COLLECTION_ID || "6083f919fa3c2258f1cd9ca2";
export const WEBFLOW_SHOWS_COLLECTION_ID =
  process.env.WEBFLOW_SHOWS_COLLECTION_ID || "65326284a02877d79b4e8f5d";

function getToken() {
  const token = process.env.WEBFLOW_API_TOKEN;
  if (!token) throw new Error("Missing required environment variable: WEBFLOW_API_TOKEN");
  return token;
}

async function webflowRequest(path: string, init?: RequestInit) {
  const response = await fetch(`${WEBFLOW_API_BASE}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${getToken()}`,
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
      ...init?.headers,
    },
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Webflow request failed (${response.status}): ${body}`);
  }

  return response.json();
}

function normalizeName(value: string) {
  return value.trim().normalize("NFKD").toLocaleLowerCase("en").replace(/æ/g, "ae");
}

export type WebflowResidentProfile = {
  itemId: string;
  name: string;
  slug: string;
  profilePictureUrl: string | null;
  profilePictureAlt: string | null;
  radioShow: string | null;
  city: string | null;
  about: string | null;
  followLink: string | null;
};

function optionalText(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function richTextToPlainText(value: unknown) {
  const html = optionalText(value);
  if (!html) return null;
  return html
    .replace(/<br\s*\/?\s*>/gi, "\n")
    .replace(/<\/p\s*>|<\/li\s*>|<\/h[1-6]\s*>/gi, "\n")
    .replace(/<li(?:\s[^>]*)?>/gi, "• ")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\n{3,}/g, "\n\n")
    .trim() || null;
}

export async function listWebflowResidentProfiles(): Promise<WebflowResidentProfile[]> {
  const profiles: WebflowResidentProfile[] = [];
  let offset = 0;

  while (true) {
    const data = (await webflowRequest(
      `/collections/${WEBFLOW_RESIDENTS_COLLECTION_ID}/items?limit=100&offset=${offset}`,
    )) as {
      items?: Array<{
        id?: string;
        fieldData?: {
          name?: string;
          slug?: string;
          "profile-picture"?: { url?: string; alt?: string };
          "radio-show-2"?: string;
          city?: string;
          bio?: string;
          "facebook-link"?: string;
        };
      }>;
    };
    const items = data.items || [];

    for (const item of items) {
      const fields = item.fieldData;
      const name = optionalText(fields?.name);
      const slug = optionalText(fields?.slug);
      if (!item.id || !name || !slug) continue;
      profiles.push({
        itemId: item.id,
        name,
        slug,
        profilePictureUrl: optionalText(fields?.["profile-picture"]?.url),
        profilePictureAlt: optionalText(fields?.["profile-picture"]?.alt),
        radioShow: optionalText(fields?.["radio-show-2"]),
        city: optionalText(fields?.city),
        about: richTextToPlainText(fields?.bio),
        followLink: optionalText(fields?.["facebook-link"]),
      });
    }

    if (items.length < 100) break;
    offset += items.length;
  }

  return profiles;
}

export async function findResidentItemId(producerName: string): Promise<string> {
  const matches: string[] = [];
  let offset = 0;

  while (true) {
    const data = (await webflowRequest(
      `/collections/${WEBFLOW_RESIDENTS_COLLECTION_ID}/items?limit=100&offset=${offset}`,
    )) as { items?: Array<{ id?: string; fieldData?: { name?: string } }> };
    const items = data.items || [];

    for (const item of items) {
      if (
        item.id &&
        typeof item.fieldData?.name === "string" &&
        normalizeName(item.fieldData.name) === normalizeName(producerName)
      ) {
        matches.push(item.id);
      }
    }

    if (items.length < 100) break;
    offset += items.length;
  }

  if (matches.length === 0) {
    throw new Error(`No Webflow Resident matches producer "${producerName}".`);
  }
  if (matches.length > 1) {
    throw new Error(`Multiple Webflow Residents match producer "${producerName}".`);
  }
  return matches[0];
}

export async function findResidentItemIdBySlug(residentSlug: string): Promise<string> {
  const matches: string[] = [];
  let offset = 0;

  while (true) {
    const data = (await webflowRequest(
      `/collections/${WEBFLOW_RESIDENTS_COLLECTION_ID}/items?limit=100&offset=${offset}`,
    )) as { items?: Array<{ id?: string; fieldData?: { slug?: string } }> };
    const items = data.items || [];
    for (const item of items) {
      if (item.id && item.fieldData?.slug === residentSlug) matches.push(item.id);
    }
    if (items.length < 100) break;
    offset += items.length;
  }

  if (matches.length !== 1) {
    throw new Error(
      matches.length === 0
        ? `No Webflow Resident matches slug "${residentSlug}".`
        : `Multiple Webflow Residents match slug "${residentSlug}".`,
    );
  }
  return matches[0];
}

function escapeHtml(value: string) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function plainTextToRichText(value: string | null) {
  if (!value) return null;
  return value
    .split(/\n{2,}/)
    .map((paragraph) => `<p>${escapeHtml(paragraph).replace(/\n/g, "<br>")}</p>`)
    .join("");
}

export async function updatePublishedResidentProfile(params: {
  itemId: string;
  name?: string;
  slug?: string;
  radioShow: string | null;
  city: string | null;
  about: string | null;
  followLink: string | null;
}) {
  await webflowRequest(
    `/collections/${WEBFLOW_RESIDENTS_COLLECTION_ID}/items/${params.itemId}/live?skipInvalidFiles=false`,
    {
      method: "PATCH",
      body: JSON.stringify({
        isArchived: false,
        isDraft: false,
        fieldData: {
          ...(params.name ? { name: params.name } : {}),
          ...(params.slug ? { slug: params.slug } : {}),
          "radio-show-2": params.radioShow,
          city: params.city,
          bio: plainTextToRichText(params.about),
          "facebook-link": params.followLink,
        },
      }),
    },
  );
}

export function toWebflowSlug(value: string) {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 240) || "radio-show";
}

export type PublishedWebflowShow = {
  id: string;
  name: string;
  slug: string;
  residentItemId: string;
  mixcloudUrl: string;
  publishedAt: string | null;
};

export async function listPublishedShowsWithMixcloud(): Promise<PublishedWebflowShow[]> {
  const shows: PublishedWebflowShow[] = [];
  let offset = 0;

  while (true) {
    const data = (await webflowRequest(
      `/collections/${WEBFLOW_SHOWS_COLLECTION_ID}/items/live?limit=100&offset=${offset}`,
    )) as {
      items?: Array<{
        id?: string;
        lastPublished?: string;
        lastUpdated?: string;
        fieldData?: { name?: string; slug?: string; resident?: string; mixcloud?: string };
      }>;
    };
    const items = data.items || [];

    for (const item of items) {
      const fields = item.fieldData;
      if (item.id && fields?.resident && fields.mixcloud) {
        shows.push({
          id: item.id,
          name: fields.name || "Untitled show",
          slug: fields.slug || "",
          residentItemId: fields.resident,
          mixcloudUrl: fields.mixcloud,
          publishedAt: item.lastPublished || item.lastUpdated || null,
        });
      }
    }

    if (items.length < 100) break;
    offset += items.length;
  }

  return shows;
}

export async function createPublishedShow(params: {
  name: string;
  slug: string;
  imageUrl: string;
  residentItemId: string;
  mixcloudUrl: string;
}) {
  const data = (await webflowRequest(
    `/collections/${WEBFLOW_SHOWS_COLLECTION_ID}/items/live?skipInvalidFiles=false`,
    {
      method: "POST",
      body: JSON.stringify({
        isArchived: false,
        isDraft: false,
        fieldData: {
          name: params.name,
          slug: params.slug,
          image: { url: params.imageUrl, alt: `${params.name} cover` },
          resident: params.residentItemId,
          mixcloud: params.mixcloudUrl,
        },
      }),
    },
  )) as { id?: string };

  if (!data.id) throw new Error("Webflow did not return a CMS item ID.");
  return data.id;
}
