// Pulls everyone registered with the FEC as a presidential candidate and writes
// candidates.json. No dependencies; needs Node 18+.
//
//   FEC_API_KEY=... node scripts/fetch-fec-candidates.mjs
//
// Without a key it uses DEMO_KEY, which allows only about 10 requests an hour
// (one run makes about 6). Free keys: https://api.data.gov/signup/

import { readFile, writeFile, rename } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const ELECTION_YEAR = 2028;
const THRESHOLD = 5000; // 52 U.S.C. 30101(2): more than $5,000 raised or spent
const KEY = process.env.FEC_API_KEY || "DEMO_KEY";
const OUT = fileURLToPath(new URL("../candidates.json", import.meta.url));

async function getPage(page, attempt = 1) {
  const url = new URL("https://api.open.fec.gov/v1/candidates/totals/");
  url.search = new URLSearchParams({
    api_key: KEY, office: "P", election_year: ELECTION_YEAR, election_full: "true",
    per_page: 100, page, sort: "candidate_id", // unique sort key, so pages never overlap
  });
  let problem;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(60_000) });
    if (res.ok) return await res.json();
    problem = `HTTP ${res.status}`;
    if (res.status < 500) attempt = Infinity; // bad key or rate limit: retrying will not help
  } catch (err) {
    problem = err.message;
  }
  if (attempt >= 4) throw new Error(`FEC API, page ${page}: ${problem}`);
  await new Promise((r) => setTimeout(r, attempt * 5000));
  return getPage(page, attempt + 1);
}

const HONORIFIC = /^(MR|MRS|MS|MISS|DR|ESQ|HON|REV|SIR)\.?$/;
const SUFFIX = /^(JR|SR|II|III|IV|V)\.?$/;

const titleCase = (s) =>
  s.toLowerCase()
    .replace(/(^|[\s\-(."])(\p{L})/gu, (_, a, b) => a + b.toUpperCase())
    .replace(/(^|[\s-])(\p{L}{0,2}')(\p{L})/gu, (_, a, b, c) => a + b + c.toUpperCase()) // O'Rhoan, De'Vaughn
    .replace(/ And /g, " and ")
    .replace(/\bMc(\p{L})/gu, (_, c) => "Mc" + c.toUpperCase());

// "WALKER, ANN MARIE DR. III" -> "Ann Marie Walker III"
export function displayName(raw) {
  const [last = "", ...rest] = raw.replace(/''/g, "'").split(",");
  const suffixes = [];
  const clean = (part) =>
    part.trim().split(/\s+/).filter((w) => {
      if (SUFFIX.test(w)) { suffixes.push(w.replace(".", "")); return false; }
      if (/^[\d()-]{7,}$/.test(w)) return false; // some filers put a phone number in the name field
      return w && !HONORIFIC.test(w);
    }).join(" ");
  const family = clean(last);
  const given = clean(rest.join(" "));
  const suffix = [...new Set(suffixes)].map((s) => (/^[JS]R$/.test(s) ? titleCase(s) + "." : s)).join(" ");
  return [titleCase(given), titleCase(family), suffix].filter(Boolean).join(" ") || raw;
}

const NO_PARTY = new Set(["IND", "NNE", "NON", "NPA", "UN", "UNK", "W", "N", "NOP", "N/A"]);
function party(code, full) {
  if (code === "DEM") return ["Democratic", "dem"];
  if (code === "REP") return ["Republican", "rep"];
  if (code === "W") return ["Write-in", "ind"];
  if (code === "IND") return ["Independent", "ind"];
  if (code === "UN") return ["Unaffiliated", "ind"];
  if (!code || /^N\/A$/i.test(full ?? "") || NO_PARTY.has(code)) return ["No party listed", "ind"];
  const label = (!full || full === code ? code : titleCase(full)).replace(/ Party$/, "");
  return [label === "Other" ? "Other party" : label, "other"];
}

async function main() {
  const first = await getPage(1);
  const rows = [...first.results];
  for (let p = 2; p <= first.pagination.pages; p++) rows.push(...(await getPage(p)).results);

  const byId = new Map(rows.map((r) => [r.candidate_id, r]));
  if (byId.size !== first.pagination.count)
    throw new Error(`Expected ${first.pagination.count} filings, got ${byId.size}. Not writing.`);

  let previous = null;
  try { previous = JSON.parse(await readFile(OUT, "utf8")); }
  catch (err) { if (err.code !== "ENOENT") throw err; }
  if (previous && byId.size < previous.filings * 0.8)
    throw new Error(`Filings fell from ${previous.filings} to ${byId.size}. Not writing.`);

  const today = new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" });
  const seen = new Map();
  for (const c of previous?.candidates ?? []) for (const id of c.ids) seen.set(id, c.added);

  // Some people register several times. Same name and state counts as one person.
  const people = new Map();
  for (const r of byId.values()) {
    const name = displayName(r.name);
    const key = `${name.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "")}|${r.address_state}`;
    if (!people.has(key)) people.set(key, []);
    people.get(key).push(r);
  }

  const candidates = [...people.values()].map((group) => {
    // Show the registration with the most money, then the latest paperwork.
    // Never add them up: duplicate registrations can report the same committee.
    const moved = (r) => Math.max(r.receipts ?? 0, r.disbursements ?? 0);
    group.sort((a, b) => moved(b) - moved(a) || (b.last_f2_date ?? "").localeCompare(a.last_f2_date ?? ""));
    const r = group[0];
    const [partyName, partyGroup] = party(r.party, r.party_full);
    const ids = group.map((g) => g.candidate_id);
    // The day a person joined this list. On the first run we only have FEC dates.
    const added = ids.map((id) => seen.get(id)).filter(Boolean).sort()[0]
      ?? (previous ? today : group.map((g) => g.first_file_date).filter(Boolean).sort()[0] ?? null);
    return {
      ids, name: displayName(r.name), party: partyName, group: partyGroup,
      state: r.address_state ?? null, // street address and city are deliberately left out
      filed: group.map((g) => g.last_f2_date).filter(Boolean).sort().at(-1) ?? null,
      added,
      raised: r.receipts ?? 0, spent: r.disbursements ?? 0, through: r.coverage_end_date ?? null,
      active: moved(r) > THRESHOLD,
    };
  }).sort((a, b) => (b.filed ?? "").localeCompare(a.filed ?? "") || a.name.localeCompare(b.name));

  const out = { electionYear: ELECTION_YEAR, checkedAt: new Date().toISOString(), filings: byId.size, candidates };
  // One candidate per line keeps the daily diffs readable.
  const body = JSON.stringify({ ...out, candidates: [] }).replace(
    '"candidates":[]', () => `"candidates":[\n${candidates.map((c) => JSON.stringify(c)).join(",\n")}\n]`);
  JSON.parse(body);
  await writeFile(OUT + ".tmp", body + "\n");
  await rename(OUT + ".tmp", OUT);
  console.log(`${byId.size} filings, ${candidates.length} people, ${candidates.filter((c) => c.active).length} past $${THRESHOLD}`);
}

main().catch((err) => { console.error(err.message); process.exit(1); });
