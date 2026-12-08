import type { APIRoute } from "astro";

export const prerender = false;

const API = "https://api.nukavsevmeste.org";

type VoteCounts = { yes?: number; no?: number };
type Performance = {
  id: string;
  season: string;
  episode: string;
  song: string;
  score: number | null;
  yes: number;
  no: number;
};

function isHidden(value: unknown): boolean {
  return value === true || value === 1 ||
    ["true", "1"].includes(String(value ?? "").trim().toLowerCase());
}

function firstImage(person: Record<string, unknown>): string {
  const candidates = [
    ...(Array.isArray(person.photos) ? person.photos : []),
    person.photo,
  ];
  for (const candidate of candidates) {
    if (typeof candidate !== "string" || !candidate.trim()) continue;
    try {
      const url = new URL(candidate);
      if (url.protocol === "https:") return url.toString();
    } catch {
      // Ignore malformed or non-URL image values.
    }
  }
  return "";
}

function normalizeName(value: string): string {
  return value.normalize("NFKC").trim().toLocaleLowerCase("ru").replace(/ё/g, "е");
}

export const GET: APIRoute = async () => {
  try {
    const archiveResponse = await fetch(API + "/api/participants", {
      headers: { accept: "application/json" },
    });
    if (!archiveResponse.ok) {
      throw new Error("Participant archive request failed");
    }

    const archive = await archiveResponse.json() as {
      participants?: Array<Record<string, unknown>>;
    };
    const participants = Array.isArray(archive.participants)
      ? archive.participants.filter((person) => person && !isHidden(person.hidden))
      : [];

    const ids = [...new Set(
      participants
        .map((person) => String(person.id ?? ""))
        .filter((id) => /^[a-zA-Z0-9._-]{1,100}$/.test(id)),
    )];

    const polls: Record<string, VoteCounts> = {};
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
        return response.json() as Promise<{ polls?: Record<string, VoteCounts> }>;
      }));

      for (const result of responses) {
        Object.assign(polls, result.polls ?? {});
      }
    }

    const groups = new Map<string, {
      name: string;
      photo: string;
      yes: number;
      no: number;
      performances: Performance[];
    }>();

    for (const person of participants) {
      const name = (String(person.firstName ?? "") + " " + String(person.lastName ?? "")).trim();
      const key = normalizeName(name);
      if (!key) continue;

      const id = String(person.id ?? "");
      const vote = polls[id] ?? {};
      const yes = Math.max(0, Number(vote.yes) || 0);
      const no = Math.max(0, Number(vote.no) || 0);
      const existing = groups.get(key) ?? {
        name,
        photo: firstImage(person),
        yes: 0,
        no: 0,
        performances: [],
      };

      existing.yes += yes;
      existing.no += no;
      if (!existing.photo) existing.photo = firstImage(person);
      existing.performances.push({
        id,
        season: String(person.season ?? ""),
        episode: String(person.episode ?? ""),
        song: String(person.song ?? ""),
        score: person.score === null || person.score === undefined || person.score === ""
          ? null
          : Number.isFinite(Number(person.score)) ? Number(person.score) : null,
        yes,
        no,
      });
      groups.set(key, existing);
    }

    const ranking = [...groups.values()]
      .map((person) => {
        const total = person.yes + person.no;
        const seasons = [...new Set(person.performances.map((item) => item.season).filter(Boolean))];
        return {
          ...person,
          slug: person.name.toLocaleLowerCase("ru").replace(/[а-яё]/g, (char) => ({а:"a",б:"b",в:"v",г:"g",д:"d",е:"e",ё:"e",ж:"zh",з:"z",и:"i",й:"y",к:"k",л:"l",м:"m",н:"n",о:"o",п:"p",р:"r",с:"s",т:"t",у:"u",ф:"f",х:"h",ц:"ts",ч:"ch",ш:"sh",щ:"sch",ъ:"",ы:"y",ь:"",э:"e",ю:"yu",я:"ya"} as Record<string,string>)[char] ?? char).replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0,150) || "participant",
          total,
          percent: total ? person.yes / total : 0,
          seasons,
          performancesCount: person.performances.length,
        };
      })
      .sort((a, b) =>
        b.yes - a.yes ||
        b.total - a.total ||
        b.percent - a.percent ||
        a.name.localeCompare(b.name, "ru")
      );

    return new Response(JSON.stringify({ ranking, updatedAt: new Date().toISOString() }), {
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "public, max-age=20, s-maxage=30, stale-while-revalidate=60",
        "x-content-type-options": "nosniff",
      },
    });
  } catch (error) {
    console.error("Rating data unavailable:", error);
    return new Response(JSON.stringify({ error: "Рейтинг временно недоступен" }), {
      status: 502,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      },
    });
  }
};
