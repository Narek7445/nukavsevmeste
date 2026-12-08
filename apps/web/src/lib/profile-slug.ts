const transliteration: Record<string, string> = {
  а: "a", б: "b", в: "v", г: "g", д: "d", е: "e", ё: "e",
  ж: "zh", з: "z", и: "i", й: "y", к: "k", л: "l", м: "m",
  н: "n", о: "o", п: "p", р: "r", с: "s", т: "t", у: "u",
  ф: "f", х: "kh", ц: "ts", ч: "ch", ш: "sh", щ: "shch",
  ъ: "", ы: "y", ь: "", э: "e", ю: "yu", я: "ya",
};

// A source record may split the first name across firstName/lastName.
const nameAliases: Record<string, string> = {
  "дар я манакова": "Дарья Манакова",
};

// Keep old/generated variants resolving to one permanent profile URL.
const slugAliases: Record<string, string> = {
  "dar-ya-manakova": "darya-manakova",
};

export function normalizeProfileName(value: string): string {
  const normalized = value
    .normalize("NFKC")
    .replace(/[\u00ad\u200b-\u200f\u202a-\u202e\u2060\ufeff]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return nameAliases[normalized.toLocaleLowerCase("ru")] ?? normalized;
}

export function normalizeProfileSlug(value: string): string {
  const slug = value
    .normalize("NFKC")
    .replace(/[\u00ad\u200b-\u200f\u202a-\u202e\u2060\ufeff]/g, "")
    .toLocaleLowerCase("en")
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 150);
  return slugAliases[slug] ?? slug;
}

export function slugifyProfileName(value: string): string {
  const normalized = normalizeProfileName(value).toLocaleLowerCase("ru");
  const latin = Array.from(normalized, (character) => transliteration[character] ?? character).join("");
  return normalizeProfileSlug(latin.replace(/[^a-z0-9]+/g, "-")) || "participant";
}
