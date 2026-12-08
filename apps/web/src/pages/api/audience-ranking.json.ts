import type { APIRoute } from "astro";
import { normalizeProfileName, slugifyProfileName } from "../../lib/profile-slug";

export const prerender = false;

const API = "https://api.nukavsevmeste.org";

export const GET: APIRoute = async () => {
  try {
    const archiveResponse = await fetch(API + "/api/participants", {
      headers: { accept: "application/json" },
    });
    if (!archiveResponse.ok) throw new Error("Participant archive request failed");
    const archive = await archiveResponse.json() as { participants?: Array<Record<string, unknown>> };
    const participants = Array.isArray(archive.participants)
      ? archive.participants.filter((person) =>
          person &&
          person.hidden !== true &&
          person.hidden !== 1 &&
          !["true", "1"].includes(String(person.hidden ?? "").trim().toLowerCase())
        )
      : [];

    const ids = [...new Set(participants
      .map((person) => String(person.id ?? ""))
      .filter((id) => /^[a-zA-Z0-9._-]{1,100}$/.test(id)))];

    const polls: Record<string, { yes?: number; no?: number }> = {};
    for (let offset = 0; offset < ids.length; offset += 320) {
      const chunks: string[][] = [];
      for (let start = offset; start < Math.min(offset + 320, ids.length); start += 80) {
        chunks.push(ids.slice(start, start + 80));
      }
      const responses = await Promise.all(chunks.map(async (chunk) => {
        const response = await fetch(API + "/api/polls?ids=" + chunk.join(","), {
          headers: { accept: "application/json" },
        });
        if (!response.ok) throw new Error("Audience poll request failed");
        return response.json() as Promise<{ polls?: Record<string, { yes?: number; no?: number }> }>;
      }));
      for (const result of responses) Object.assign(polls, result.polls ?? {});
    }

    const groups = new Map<string, {
      name: string;
      yes: number;
      no: number;
      photo: string;
    }>();

    for (const participant of participants) {
      const name = normalizeProfileName((String(participant.firstName ?? participant.first_name ?? "") + " " + String(participant.lastName ?? participant.last_name ?? "")).trim() || String(participant.fullName ?? participant.name ?? "").trim());
      const key = name.toLocaleLowerCase("ru");
      if (!key) continue;
      const group = groups.get(key) ?? {
        name,
        yes: 0,
        no: 0,
        photo: Array.isArray(participant.photos)
          ? String(participant.photos.find((photo) => typeof photo === "string" && photo.trim()) ?? participant.photo ?? "")
          : String(participant.photo ?? ""),
      };
      const vote = polls[String(participant.id)] ?? {};
      group.yes += Number(vote.yes) || 0;
      group.no += Number(vote.no) || 0;
      if (!group.photo) {
        group.photo = Array.isArray(participant.photos)
          ? String(participant.photos.find((photo) => typeof photo === "string" && photo.trim()) ?? participant.photo ?? "")
          : String(participant.photo ?? "");
      }
      groups.set(key, group);
    }

    const ranking = [...groups.values()]
      .map((group) => {
        const total = group.yes + group.no;
        return { ...group, total, percent: total ? group.yes / total : 0 };
      })
      .filter((group) => group.total > 0)
      .sort((a, b) =>
        b.yes - a.yes ||
        b.total - a.total ||
        b.percent - a.percent ||
        a.name.localeCompare(b.name, "ru")
      )
      .slice(0, 3)
      .map((person, index) => ({
        place: index + 1,
        name: person.name,
        slug: slugifyProfileName(person.name),
        percent: Math.round(person.percent * 100),
        yes: person.yes,
        photo: person.photo,
      }));

    return new Response(JSON.stringify({ ranking }), {
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "public, max-age=60, s-maxage=120",
        "x-content-type-options": "nosniff",
      },
    });
  } catch (error) {
    console.error("Audience ranking unavailable:", error);
    return new Response(JSON.stringify({ error: "Audience ranking is temporarily unavailable" }), {
      status: 502,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      },
    });
  }
};
