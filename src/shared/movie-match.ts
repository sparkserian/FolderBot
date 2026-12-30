// Decides whether a movie from a metadata search really is the movie a filename names.
// A search always returns something, so the first result is only used when its title and
// year agree with the file.

export interface MovieCandidate {
  title: string;
  // Other names the source knows the movie by: its original-language title, aliases.
  otherTitles?: string[];
  year?: number;
}

export interface MovieWanted {
  // The title from the filename first, then any "AKA" title.
  titles: string[];
  year?: number;
}

// Pick the candidate that matches, or null. Candidates are in the source's relevance order,
// which breaks ties.
export function pickMovieMatch<T extends MovieCandidate>(candidates: T[], wanted: MovieWanted): T | null {
  const wantedKeys = wanted.titles.map(movieTitleKey).filter(Boolean);
  if (wantedKeys.length === 0) {
    return null;
  }

  let best: { candidate: T; score: number } | null = null;

  for (const candidate of candidates) {
    const score = scoreCandidate(candidate, wantedKeys, wanted.year);
    if (score > 0 && (!best || score > best.score)) {
      best = { candidate, score };
    }
  }

  return best?.candidate ?? null;
}

// Compare titles without case, accents, punctuation or a leading article, so
// "Focker In Law" matches "Focker-in-Law" and "Dune Part Two" matches "Dune: Part Two".
export function movieTitleKey(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/['’`]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/^(?:the|a|an) /, "");
}

function scoreCandidate(candidate: MovieCandidate, wantedKeys: string[], wantedYear?: number): number {
  const yearGap =
    typeof wantedYear === "number" && typeof candidate.year === "number" ? Math.abs(candidate.year - wantedYear) : null;

  // Festival and theatrical releases can fall in different years, so allow one year either way.
  if (yearGap !== null && yearGap > 1) {
    return 0;
  }

  const names = [candidate.title, ...(candidate.otherTitles ?? [])].filter(Boolean);
  let titleScore = 0;

  for (const name of names) {
    const key = movieTitleKey(name);
    if (!key) {
      continue;
    }

    if (wantedKeys.includes(key)) {
      titleScore = Math.max(titleScore, 3);
      continue;
    }

    // The source has a subtitle the file left off ("Avatar: The Way of Water" for "Avatar").
    // Only trusted when the year agrees exactly.
    const mainTitle = name.split(/\s*[:–—]\s*|\s+-\s+/)[0];
    const mainKey = movieTitleKey(mainTitle);
    if (mainKey && mainKey !== key && wantedKeys.includes(mainKey) && yearGap === 0) {
      titleScore = Math.max(titleScore, 1);
    }
  }

  if (titleScore === 0) {
    return 0;
  }

  const yearScore = yearGap === 0 ? 2 : yearGap === 1 ? 1 : 0;
  return titleScore * 10 + yearScore;
}
