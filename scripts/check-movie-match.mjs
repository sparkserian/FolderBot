// Checks for confirming a movie search result against the file name. Run with: npm run check:match
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const projectRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const { parseMediaName } = require(path.join(projectRoot, "dist-electron", "shared", "filename-parser.js"));
const { pickMovieMatch } = require(path.join(projectRoot, "dist-electron", "shared", "movie-match.js"));

function wantedFrom(fileName) {
  const parsed = parseMediaName(fileName);
  return { titles: [parsed.normalizedTitle, parsed.alternateTitle].filter(Boolean), year: parsed.year };
}

// [description, file name, search results, expected title or null]
const cases = [
  [
    "hyphenated title matches",
    "Focker.In-Law.2026.1080p.10bit.WEBRip.6CH.x265.HEVC-PSA.mkv",
    [{ title: "Focker-in-Law", year: 2026 }],
    "Focker-in-Law"
  ],
  [
    "the first result is skipped when its title is a different movie",
    "Law.2026.1080p.mkv",
    [{ title: "Focker-in-Law", year: 2026 }, { title: "Law", year: 2026 }],
    "Law"
  ],
  ["no result with the title means no match", "Law.2026.1080p.mkv", [{ title: "Focker-in-Law", year: 2026 }], null],
  ["a year two off is rejected", "Dune.2021.1080p.mkv", [{ title: "Dune", year: 1984 }], null],
  ["a year one off is allowed", "Parasite.2020.1080p.mkv", [{ title: "Parasite", year: 2019 }], "Parasite"],
  [
    "the exact year beats one year off",
    "The.Thing.1982.mkv",
    [{ title: "The Thing", year: 1981 }, { title: "The Thing", year: 1982 }],
    "The Thing"
  ],
  ["punctuation is ignored", "Dune.Part.Two.2024.2160p.mkv", [{ title: "Dune: Part Two", year: 2024 }], "Dune: Part Two"],
  ["accents are ignored", "Amelie.2001.mkv", [{ title: "Amélie", year: 2001 }], "Amélie"],
  [
    "a subtitle the file left off is accepted for the same year",
    "Avatar.2022.1080p.mkv",
    [{ title: "Avatar: The Way of Water", year: 2022 }],
    "Avatar: The Way of Water"
  ],
  ["a subtitle is not accepted for another year", "Avatar.2023.mkv", [{ title: "Avatar: The Way of Water", year: 2022 }], null],
  [
    "the AKA title matches the original-language title",
    "Proxies.A.K.A.En.nombre.de.otro.2026.DUAL-AUDIO.SPA-ENG..mkv",
    [{ title: "Proxies", otherTitles: ["En nombre de otro"], year: 2026 }],
    "Proxies"
  ],
  [
    "the AKA title alone finds the English title",
    "Proxies.A.K.A.En.nombre.de.otro.2026.mkv",
    [{ title: "Stand-In", otherTitles: ["En nombre de otro"], year: 2026 }],
    "Stand-In"
  ]
];

let passed = 0;
let failed = 0;
for (const [description, fileName, results, expected] of cases) {
  const match = pickMovieMatch(results, wantedFrom(fileName));
  const actual = match ? match.title : null;
  if (actual === expected) {
    passed += 1;
    console.log(`  ok   ${description}`);
  } else {
    failed += 1;
    console.log(`  FAIL ${description}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
  }
}

console.log(`${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
