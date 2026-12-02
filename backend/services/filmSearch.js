const { showAsFilm } = require("./tmdbMedia");

// Searching for films by title, forgiving of typos. TMDb's own search only finds titles containing every word as
// typed, so "intersteller" or "the shawshank redemtion" find nothing. The search TMDb was asked for always comes
// first; when it finds nothing that looks like what was meant, TMDb is also asked a few looser versions of the query
// (one word left out, words cut short, the words run together), which it matches by word prefix, and whatever comes
// back is kept only if its title is spelled close to the query

const MAX_RESULTS = 20;
const MAX_FALLBACK_QUERIES = 6;
// How long the looser searches may take, together; whatever hasn't come back by then is left out
const FALLBACK_TIME_MS = 1500;
// A film found only by a looser search must be at least this close to the query (0...1)
const MIN_FALLBACK_SIMILARITY = 0.65;
// A result this well known that matches the query as typed means the search found what was meant
const STRONG_VOTES = 25;

// Lowercase, without accents, "&" as "and", punctuation as spaces and a leading article dropped, so "Home, Alone"
// matches "Home Alone", "amelie" matches "Amélie" and "godfather" matches "The Godfather"
function normalizeTitle(title = "") {
    return String(title)
        .normalize("NFD")
        .replace(/\p{M}/gu, "")
        .toLowerCase()
        .replace(/&/g, " and ")
        .replace(/[^\p{L}\p{N}\s]/gu, " ")
        .replace(/\s+/g, " ")
        .trim()
        .replace(/^(the|a|an) (?=\S)/, "");
}

// Without spaces, so "spiderman" matches "Spider-Man"
const squash = (text) => text.replace(/ /g, "");

// Edits (insertions, deletions, substitutions and swaps of neighbouring letters) to turn a into b
function editDistance(a, b) {
    if (a === b) return 0;
    if (!a.length) return b.length;
    if (!b.length) return a.length;
    let before = null;
    let previous = Array.from({ length: b.length + 1 }, (_, j) => j);
    for (let i = 1; i <= a.length; i++) {
        const row = [i];
        for (let j = 1; j <= b.length; j++) {
            const cost = a[i - 1] === b[j - 1] ? 0 : 1;
            row[j] = Math.min(previous[j] + 1, row[j - 1] + 1, previous[j - 1] + cost);
            if (before && i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
                row[j] = Math.min(row[j], before[j - 2] + 1);
            }
        }
        before = previous;
        previous = row;
    }
    return previous[b.length];
}

// 1 for the same text, falling towards 0 the more edits apart they are
function ratio(a, b) {
    const length = Math.max(a.length, b.length);
    return length ? 1 - editDistance(a, b) / length : 1;
}

/// How close a normalized title is to a normalized query, 0...1: the whole title, the start of the title (for a
/// query that's only part of it, scored a little lower) or word by word, whichever is closest
function similarity(title, query) {
    if (!title || !query) return 0;
    const t = squash(title);
    const q = squash(query);
    let best = ratio(t, q);
    if (q.length >= 4 && t.length > q.length) {
        for (const length of [q.length - 1, q.length, q.length + 1]) {
            best = Math.max(best, 0.9 * ratio(t.slice(0, length), q));
        }
    }
    const titleWords = title.split(" ");
    const queryWords = query.split(" ");
    if (queryWords.length > 1 || titleWords.length > 1) {
        // Each query word against the title word closest to it, longer words counting for more
        let total = 0;
        let matched = 0;
        for (const word of queryWords) {
            const closest = Math.max(...titleWords.map((titleWord) => ratio(titleWord, word)));
            total += word.length;
            matched += word.length * closest;
        }
        best = Math.max(best, 0.95 * (matched / total));
    }
    return best;
}

/// How well a film's title matches a normalized query, 0...1, used to scale how known the film is. Exact matches
/// and matches of the title's start or words come first, as they always have; otherwise it depends on how close
/// the spelling is. found: TMDb found it from the query as typed (which can be an alternative title), so it never
/// falls below 0.3. fuzzy: false keeps such a film at 0.3, so a search that found what was meant ranks as it always has
function titleMatchWeight(movie, query, found = true, fuzzy = true) {
    const titles = [movie.title, movie.original_title, movie.name, movie.original_name].filter(Boolean).map(normalizeTitle);
    const q = squash(query);
    if (titles.some((t) => t === query || squash(t) === q)) {
        return 1;
    }
    if (titles.some((t) => t.startsWith(query) || squash(t).startsWith(q))) {
        return 0.8;
    }
    // Every query word starts some word of the title, e.g. "lost new york" in "Home Alone 2: Lost in New York"
    const queryWords = query.split(" ");
    if (titles.some((t) => {
        const words = t.split(" ");
        return queryWords.every((word) => words.some((w) => w.startsWith(word)));
    })) {
        return 0.6;
    }
    if (found && !fuzzy) {
        return 0.3;
    }
    const close = Math.max(0, ...titles.map((t) => similarity(t, query)));
    return Math.max(found ? 0.3 : 0, 0.55 * close * close);
}

// Vote count is a stable measure of how known a film is; popularity gives recent releases that haven't gathered
// votes yet a smaller boost
const fame = (movie) => Math.log10((movie.vote_count || 0) + 1) + 0.5 * Math.log10((movie.popularity || 0) + 1);

// TMDb's own ordering leans on short-term popularity, which can bury well-known films (e.g. Home Alone (1990) ranks
// 11th out of season). Rank by how known a film is instead, scaled by how well its title matches. Scaling rather than
// adding keeps an obscure exact match ("Bardo", 3 votes) from beating a known film whose title only starts with the
// query ("BARDO, False Chronicle of a Handful of Truths", 278 votes)
function relevanceScore(movie, query, found = true, fuzzy = true) {
    return titleMatchWeight(movie, query, found, fuzzy) * fame(movie);
}

/// The looser searches to try for a normalized query, most promising first: the words run together, each word
/// left out in turn, then words cut short (TMDb matches the start of a word, so "interste" finds Interstellar)
function fallbackQueries(query) {
    const words = query.split(" ").filter(Boolean);
    const queries = [];
    const add = (text) => {
        const clean = text.replace(/\s+/g, " ").trim();
        if (squash(clean).length >= 3 && clean !== query && !queries.includes(clean)) queries.push(clean);
    };
    if (words.length > 1) {
        add(words.join(""));
        // Short words such as "of" are left out last, since leaving them out rarely helps
        const order = words.map((word, i) => i).sort((a, b) => words[b].length - words[a].length);
        for (const i of order) {
            if (words[i].length >= 3) add(words.filter((_, j) => j !== i).join(" "));
        }
        for (const i of order) {
            if (words[i].length >= 5) add(words.map((word, j) => (j === i ? word.slice(0, 3) : word)).join(" "));
        }
    } else if (words.length === 1) {
        const [word] = words;
        if (word.length >= 5) {
            add(word.slice(0, Math.floor(word.length * 0.7)));
            add(word.slice(0, Math.max(4, Math.floor(word.length / 2))));
            add(word.slice(0, 3));
        }
    }
    return queries.slice(0, MAX_FALLBACK_QUERIES);
}

/// promise's value, or fallback if it fails or takes longer than ms
async function within(promise, ms, fallback) {
    let timer;
    const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(fallback), ms); });
    try {
        return await Promise.race([promise.catch(() => fallback), timeout]);
    } finally {
        clearTimeout(timer);
    }
}

const dedupe = (movies) => {
    const seen = new Set();
    return movies.filter((movie) => movie && !seen.has(movie.id) && seen.add(movie.id));
};

const rank = (movies, query, found, fuzzy = true) => movies
    .map((movie) => ({ movie, score: relevanceScore(movie, query, found, fuzzy) }))
    .sort((a, b) => b.score - a.score);

/// Films (and shows, for types including "tv", as films with negative ids) for a search, best first, at most 20.
/// get(path, params) asks TMDb; fallbackGet does the same for the looser searches (cached for longer, say)
async function searchFilms(name, { types = ["movie"], get, fallbackGet = get, timeoutMs = FALLBACK_TIME_MS } = {}) {
    const params = { query: name, include_adult: false, language: "en-US" };
    const search = (fetch, type, extra) => fetch(`search/${type}`, { ...params, ...extra })
        .then((data) => (type === "tv" ? (data.results || []).map(showAsFilm) : data.results || []));

    // Two pages, since the film being looked for can sit past TMDb's first 20 results
    const found = dedupe((await Promise.all(types.flatMap((type) => [1, 2].map((page) => search(get, type, { page }))))).flat());
    const query = normalizeTitle(name);
    const strong = found.some((movie) => titleMatchWeight(movie, query) >= 0.6 && (movie.vote_count || 0) >= STRONG_VOTES);
    // Array.prototype.sort is stable, so equal scores keep TMDb's order
    const ranked = rank(found, query, true, !strong);
    const queries = strong ? [] : fallbackQueries(query);
    if (!queries.length) return ranked.slice(0, MAX_RESULTS).map(({ movie }) => movie);

    const looser = await within(
        Promise.all(queries.flatMap((text) => types.map((type) => search(fallbackGet, type, { query: text, page: 1 }).catch(() => [])))),
        timeoutMs,
        []
    );
    const ids = new Set(found.map((movie) => movie.id));
    const extra = dedupe(looser.flat()).filter((movie) => !ids.has(movie.id)
        && Math.max(...[movie.title, movie.original_title].filter(Boolean).map((t) => similarity(normalizeTitle(t), query))) >= MIN_FALLBACK_SIMILARITY);
    const extraRanked = rank(extra, query, false);

    // A title matching the query exactly was what was typed, so it stays ahead of anything only spelled like it
    const exact = ranked.some(({ movie }) => titleMatchWeight(movie, query) === 1);
    const merged = exact
        ? [...ranked, ...extraRanked]
        : [...ranked, ...extraRanked].sort((a, b) => b.score - a.score);
    return merged.slice(0, MAX_RESULTS).map(({ movie }) => movie);
}

module.exports = {
    normalizeTitle, editDistance, similarity, titleMatchWeight, relevanceScore, fallbackQueries, searchFilms,
    MAX_RESULTS, FALLBACK_TIME_MS,
};
