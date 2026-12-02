const test = require("node:test");
const assert = require("node:assert");
const { normalizeTitle, editDistance, similarity, titleMatchWeight, fallbackQueries, searchFilms } = require("../services/filmSearch");

const film = (id, title, vote_count = 1000, extra = {}) => ({ id, title, original_title: title, vote_count, popularity: 10, ...extra });

// Answers TMDb searches from a table of query -> results (page 1 only), remembering what was asked
function fakeTmdb(table, { delay = 0 } = {}) {
    const asked = [];
    const get = async (path, params) => {
        asked.push(`${path}:${params.query}:${params.page}`);
        if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
        const results = params.page === 1 && path === "search/movie" ? table[params.query] ?? [] : [];
        return { results };
    };
    return { get, asked };
}

test("titles are normalized without case, accents, punctuation or a leading article", () => {
    assert.strictEqual(normalizeTitle("The Godfather"), "godfather");
    assert.strictEqual(normalizeTitle("Amélie"), "amelie");
    assert.strictEqual(normalizeTitle("Spider-Man: No Way Home"), "spider man no way home");
    assert.strictEqual(normalizeTitle("Fast & Furious"), "fast and furious");
    assert.strictEqual(normalizeTitle("  Home,   Alone "), "home alone");
});

test("edit distance counts swapped neighbouring letters as one edit", () => {
    assert.strictEqual(editDistance("godfather", "godfather"), 0);
    assert.strictEqual(editDistance("godfahter", "godfather"), 1);
    assert.strictEqual(editDistance("intersteller", "interstellar"), 1);
    assert.strictEqual(editDistance("spidrman", "spiderman"), 1);
    assert.strictEqual(editDistance("", "abc"), 3);
});

test("similarity forgives typos, missing spaces and partial titles, but not different titles", () => {
    assert.strictEqual(similarity("interstellar", "interstellar"), 1);
    assert.ok(similarity("interstellar", "intersteller") > 0.9);
    assert.ok(similarity("spider man", "spiderman") === 1);
    assert.ok(similarity("shawshank redemption", "shawshank redemtion") > 0.9);
    assert.ok(similarity(normalizeTitle("The Lord of the Rings: The Fellowship of the Ring"), "lord of the rigns") > 0.75);
    assert.ok(similarity("interstellar nolan s odyssey", "intersteller") > 0.75);
    assert.ok(similarity("notting hill", "intersteller") < 0.5);
});

test("exact, prefix and word matches keep their weights, and a typo weighs less than an exact match", () => {
    assert.strictEqual(titleMatchWeight(film(1, "The Godfather"), "godfather"), 1);
    assert.strictEqual(titleMatchWeight(film(1, "Spider-Man"), "spiderman"), 1);
    assert.strictEqual(titleMatchWeight(film(1, "The Godfather Part II"), "godfather"), 0.8);
    assert.strictEqual(titleMatchWeight(film(1, "Home Alone 2: Lost in New York"), "lost new york"), 0.6);
    const typo = titleMatchWeight(film(1, "Interstellar"), "intersteller", false);
    assert.ok(typo > 0.4 && typo < 0.6);
    // Found by TMDb some other way, as before
    assert.strictEqual(titleMatchWeight(film(1, "Mountain Miracle"), "amelie", true, false), 0.3);
    assert.ok(titleMatchWeight(film(1, "Notting Hill"), "intersteller", false) < 0.1);
});

test("fallback queries run words together, leave each out and cut them short", () => {
    assert.deepStrictEqual(fallbackQueries("shawshank redemtion"), ["shawshankredemtion", "redemtion", "shawshank", "sha redemtion", "shawshank red"]);
    assert.deepStrictEqual(fallbackQueries("intersteller"), ["interste", "inters", "int"]);
    assert.deepStrictEqual(fallbackQueries("spidrman"), ["spidr", "spid", "spi"]);
    // Too short to guess at
    assert.deepStrictEqual(fallbackQueries("it"), []);
    assert.ok(fallbackQueries("lord of the rigns").length <= 6);
    assert.ok(!fallbackQueries("lord of the rigns").includes("lord of the rigns"));
});

test("a search that finds what was meant is ranked as before and asks nothing more", async () => {
    const tmdb = fakeTmdb({
        "home alone": [film(2, "Home Alone 3", 900), film(3, "Home Alone 2: Lost in New York", 9000), film(1, "Home Alone", 12000)],
    });
    const results = await searchFilms("home alone", { get: tmdb.get });
    assert.deepStrictEqual(results.map((m) => m.id), [1, 3, 2]);
    assert.deepStrictEqual(tmdb.asked, ["search/movie:home alone:1", "search/movie:home alone:2"]);
});

test("a misspelled title is found through looser searches, best spelled and best known first", async () => {
    const tmdb = fakeTmdb({
        intersteller: [],
        interste: [film(10, "Interstellar", 37000), film(11, "Interstellar: Nolan's Odyssey", 40), film(12, "Interstate 60", 600)],
        int: [film(13, "Inside Out", 22000), film(10, "Interstellar", 37000)],
    });
    const results = await searchFilms("intersteller", { get: tmdb.get });
    assert.strictEqual(results[0].id, 10);
    assert.ok(results.some((m) => m.id === 11));
    // Not spelled like the query
    assert.ok(!results.some((m) => m.id === 13));
    assert.strictEqual(new Set(results.map((m) => m.id)).size, results.length);
});

test("an obscure film titled exactly as typed stays ahead of better-known near spellings", async () => {
    const tmdb = fakeTmdb({
        bardi: [film(20, "Bardi", 2)],
        bar: [film(21, "Bard", 5000)],
    });
    const results = await searchFilms("bardi", { get: tmdb.get });
    assert.strictEqual(results[0].id, 20);
    assert.ok(results.some((m) => m.id === 21));
});

test("shows from looser searches come back as films", async () => {
    const tmdb = fakeTmdb({});
    const get = async (path, params) => (path === "search/tv" && params.query === "breaking"
        ? { results: [{ id: 1396, name: "Breaking Bad", original_name: "Breaking Bad", first_air_date: "2008-01-20", vote_count: 15000, popularity: 100 }] }
        : tmdb.get(path, params));
    const results = await searchFilms("breaking bda", { get, types: ["movie", "tv"] });
    assert.strictEqual(results[0].id, -1396);
});

test("looser searches that take too long are left out", async () => {
    const slow = fakeTmdb({ interste: [film(10, "Interstellar", 37000)] }, { delay: 200 });
    const get = (path, params) => (params.query === "intersteller" ? Promise.resolve({ results: [] }) : slow.get(path, params));
    const started = Date.now();
    const results = await searchFilms("intersteller", { get, timeoutMs: 50 });
    assert.deepStrictEqual(results, []);
    assert.ok(Date.now() - started < 190);
});

test("a failing looser search doesn't fail the others", async () => {
    const tmdb = fakeTmdb({ interste: [film(10, "Interstellar", 37000)] });
    const get = (path, params) => (params.query === "int" ? Promise.reject(new Error("TMDb is down")) : tmdb.get(path, params));
    const results = await searchFilms("intersteller", { get });
    assert.strictEqual(results[0].id, 10);
});
