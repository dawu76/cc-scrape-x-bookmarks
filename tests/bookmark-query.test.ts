import { test, expect, describe } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "path";
import { bookmark, buildFixture, createEmbeddingsDb, FIXTURE } from "./db-fixtures.ts";
import {
  toFtsQuery, rankScore, keywordSearch, listBookmarks, openDatabases, decodeVector, cosineSimilarity,
  embeddingStatus, semanticSearch, similarToBookmark, hybridSearch, listTopics
} from "../bookmark-query.ts";
import { FIXTURE_MODEL, FIXTURE_VECTORS, FIXTURE_TOPICS, FIXTURE_ASSIGNMENTS, createTopicsDb } from "./db-fixtures.ts";

function openFixture() {
  return new Database(buildFixture().dbPath, { readonly: true });
}

const ids = (results: { id: string }[]) => results.map(r => r.id).sort();

describe("toFtsQuery", () => {
  test("quotes plain words", () => {
    expect(toFtsQuery("nvidia capex")).toBe('"nvidia" "capex"');
  });
  test("turns -word into NOT", () => {
    expect(toFtsQuery("nvidia -crypto")).toBe('"nvidia" NOT "crypto"');
  });
  test("keeps phrases and operators", () => {
    expect(toFtsQuery('"rate cuts" OR fed')).toBe('"rate cuts" OR "fed"');
  });
  test("exclusions apply to every OR branch", () => {
    expect(toFtsQuery("bitcoin OR ethereum -crypto")).toBe('("bitcoin" OR "ethereum") NOT "crypto"');
  });
  test("keeps prefix searches", () => {
    expect(toFtsQuery("semi*")).toBe('"semi"*');
  });
  test("closes an unclosed phrase", () => {
    expect(toFtsQuery('"unclosed phrase')).toBe('"unclosed phrase"');
  });
  test("rejects a query with only excluded terms", () => {
    expect(() => toFtsQuery("-crypto")).toThrow();
  });
  test("rejects an empty query", () => {
    expect(() => toFtsQuery("  ")).toThrow();
  });
  test("anyTerm joins terms with OR", () => {
    expect(toFtsQuery("rate cuts coming", { anyTerm: true })).toBe('"rate" OR "cuts" OR "coming"');
  });
  test("anyTerm keeps phrases, explicit operators and exclusions", () => {
    expect(toFtsQuery('"rate cuts" nvidia AND capex -crypto', { anyTerm: true }))
      .toBe('("rate cuts" OR "nvidia" AND "capex") NOT "crypto"');
  });
  test("excludes a phrase", () => {
    expect(toFtsQuery('nvidia -"capex keeps"')).toBe('"nvidia" NOT "capex keeps"');
  });
  test("excludes a prefix", () => {
    expect(toFtsQuery("nvidia -crypt*")).toBe('"nvidia" NOT "crypt"*');
  });
  test("phrase and prefix exclusions filter search results", () => {
    const db = openFixture();
    expect(ids(keywordSearch(db, 'nvidia -"capex keeps"', {}, 10))).toEqual(["2"]);
    expect(ids(keywordSearch(db, "nvidia -crypt*", {}, 10))).toEqual(["1"]);
  });
});

describe("keywordSearch", () => {
  test("punctuation never breaks FTS", () => {
    const db = openFixture();
    for (const q of ["AT&T", "it's", "$NVDA", "covid-19", 'a"b']) {
      expect(Array.isArray(keywordSearch(db, q, {}, 10))).toBe(true);
    }
    expect(ids(keywordSearch(db, "AT&T", {}, 10))).toEqual(["3"]);
    expect(ids(keywordSearch(db, "$NVDA", {}, 10))).toEqual(["1"]);
    expect(ids(keywordSearch(db, "semi*", {}, 10))).toEqual(["3"]);
  });

  test("searches quoted text and stems words", () => {
    const db = openFixture();
    expect(ids(keywordSearch(db, "cut", {}, 10))).toEqual(["2", "4"]);
  });

  test("excludes terms", () => {
    const db = openFixture();
    expect(ids(keywordSearch(db, "nvidia -crypto", {}, 10))).toEqual(["1"]);
  });

  test("excludes terms across OR", () => {
    // Bookmark 2 mentions nvidia and crypto
    expect(ids(keywordSearch(openFixture(), "nvidia OR fed -crypto", {}, 10))).toEqual(["1", "4"]);
  });

  test("applies filters", () => {
    const db = openFixture();
    expect(ids(keywordSearch(db, "nvidia", { minLikes: 100 }, 10))).toEqual(["1"]);
  });

  test("returns full result fields", () => {
    const db = openFixture();
    const [r] = keywordSearch(db, "AT&T", {}, 10);
    expect(r).toMatchObject({
      id: "3", url: "https://x.com/carol/status/3", username: "carol", displayName: "CAROL",
      createdAt: "2026-01-15T00:00:00.000Z", capturedAt: "2026-01-16T00:00:00.000Z", likes: 300, views: 0
    });
    expect(typeof r.score).toBe("number");
  });
});

describe("filters", () => {
  test("from is case-insensitive", () => {
    expect(ids(listBookmarks(openFixture(), { from: "ALICE" }, 10))).toEqual(["1", "5"]);
  });
  test("until includes the whole day", () => {
    expect(ids(listBookmarks(openFixture(), { since: "2026-02-01", until: "2026-03-31" }, 10))).toEqual(["1", "4"]);
  });
  test("minLikes and minViews", () => {
    const db = openFixture();
    expect(ids(listBookmarks(db, { minLikes: 300 }, 10))).toEqual(["1", "3"]);
    expect(ids(listBookmarks(db, { minViews: 1 }, 10))).toEqual(["1"]);
  });
  test("ticker ignores case and $", () => {
    const db = openFixture();
    expect(ids(listBookmarks(db, { ticker: "nvda" }, 10))).toEqual(["1"]);
    expect(ids(listBookmarks(db, { ticker: "$NVDA" }, 10))).toEqual(["1"]);
  });
  test("media", () => {
    const db = openFixture();
    expect(ids(listBookmarks(db, { media: "photo" }, 10))).toEqual(["1"]);
    expect(ids(listBookmarks(db, { media: "video" }, 10))).toEqual(["3"]);
    expect(ids(listBookmarks(db, { media: "any" }, 10))).toEqual(["1", "3"]);
  });
  test("quotesOnly", () => {
    expect(ids(listBookmarks(openFixture(), { quotesOnly: true }, 10))).toEqual(["2"]);
  });
  test("savedSince uses captured_at, not created_at", () => {
    // Bookmark 1 was tweeted in March but captured in October
    expect(ids(listBookmarks(openFixture(), { savedSince: "2026-06-01" }, 10))).toEqual(["1"]);
    expect(ids(listBookmarks(openFixture(), { savedUntil: "2026-01-31" }, 10))).toEqual(["3"]);
  });
});

describe("listBookmarks", () => {
  test("returns newest created_at first", () => {
    expect(listBookmarks(openFixture(), {}, 10).map(r => r.id)).toEqual(["5", "2", "1", "4", "3"]);
  });
  test("respects the limit", () => {
    expect(listBookmarks(openFixture(), {}, 2).length).toBe(2);
  });
});

describe("rankScore", () => {
  test("higher relevance scores higher when likes and age are equal", () => {
    expect(rankScore(10, 100, 30)).toBeGreaterThan(rankScore(5, 100, 30));
  });
  test("more likes never scores lower when relevance and age are equal", () => {
    expect(rankScore(5, 1000, 30)).toBeGreaterThanOrEqual(rankScore(5, 10, 30));
  });
  test("likes add a log-scaled boost", () => {
    expect(rankScore(10, 0, 0)).toBe(10);
    expect(rankScore(10, 1000, 0)).toBeCloseTo(10 * (1 + 0.1 * Math.log1p(1000)));
  });
  test("score halves every 365 days", () => {
    expect(rankScore(10, 0, 365)).toBeCloseTo(5);
    expect(rankScore(10, 0, 730)).toBeCloseTo(2.5);
  });
  test("unknown or future dates count as new", () => {
    expect(rankScore(10, 0, NaN)).toBe(10);
    expect(rankScore(10, 0, -5)).toBe(10);
  });
});

describe("semantic", () => {
  function openWithEmbeddings() {
    const { dir, dbPath } = buildFixture();
    const embeddingsDb = createEmbeddingsDb(join(dir, "embeddings.db"), FIXTURE_MODEL, FIXTURE_VECTORS);
    return openDatabases({ db: dbPath, embeddingsDb });
  }
  const vec = (v: number[]) => new Float32Array(v);

  // Bookmark 6 is long. Its first passage points away from [0,1,0]; its second points at it.
  function openWithLongBookmark() {
    const long = Array.from({ length: 600 }, (_, i) => `word${i}`).join(" ");
    const { dir, dbPath } = buildFixture([...FIXTURE,
      bookmark("6", "erin", long, "2026-06-01T00:00:00.000Z", "2026-06-02T00:00:00.000Z")]);
    const embeddingsDb = createEmbeddingsDb(join(dir, "embeddings.db"), FIXTURE_MODEL,
      { ...FIXTURE_VECTORS, "6": [0, 0, -1], "6#2": [0.1, 1, 0] });
    return openDatabases({ db: dbPath, embeddingsDb });
  }

  test("semanticSearch scores a bookmark by its best passage, once", () => {
    const results = semanticSearch(openWithLongBookmark(), vec([0, 1, 0]), {}, 10);
    expect(results.slice(0, 2).map(r => r.id)).toEqual(["3", "6"]);
    expect(results[1].score).toBeCloseTo(1 / Math.sqrt(1.01));
    expect(results.filter(r => r.id === "6").length).toBe(1);
  });

  test("similarToBookmark leaves out every passage of the bookmark itself", () => {
    expect(similarToBookmark(openWithLongBookmark(), "6", {}, 10).map(r => r.id)).not.toContain("6");
  });

  test("embeddingStatus counts bookmarks with any passage missing", () => {
    expect(embeddingStatus(openWithLongBookmark()).missing).toBe(2);
  });

  test("decodeVector copies from an unaligned blob", () => {
    const bytes = new Uint8Array(new Float32Array([0.5, -1, 2]).buffer);
    const padded = new Uint8Array(bytes.length + 1);
    padded.set(bytes, 1);
    expect([...decodeVector(padded.subarray(1))]).toEqual([0.5, -1, 2]);
  });

  test("similarToBookmark names an unknown bookmark ID", () => {
    expect(() => similarToBookmark(openWithEmbeddings(), "999", {}, 5)).toThrow("Bookmark 999 not found");
  });

  test("an embeddings db without llm's tables names the fix", () => {
    const { dir, dbPath } = buildFixture();
    const empty = join(dir, "empty.db");
    new Database(empty).close();
    const db = openDatabases({ db: dbPath, embeddingsDb: empty });
    expect(() => embeddingStatus(db)).toThrow("No embeddings found. Run ./embed-bookmarks.sh");
  });

  test("cosineSimilarity rejects vectors of different lengths", () => {
    expect(() => cosineSimilarity(vec([1, 0, 0]), vec([1, 0, 0, 0]))).toThrow("Vector length mismatch: 3 vs 4");
  });

  test("semanticSearch rejects a query from a different model size", () => {
    expect(() => semanticSearch(openWithEmbeddings(), vec([1, 0, 0, 0]), {}, 10)).toThrow("Vector length mismatch: 3 vs 4");
  });

  test("semanticSearch orders by similarity", () => {
    const results = semanticSearch(openWithEmbeddings(), vec([1, 0, 0]), {}, 2);
    expect(results.map(r => r.id)).toEqual(["1", "2"]);
    expect(results[0].score).toBeCloseTo(1);
  });

  test("filters apply to semantic results", () => {
    expect(semanticSearch(openWithEmbeddings(), vec([1, 0, 0]), { from: "bob" }, 10).map(r => r.id)).toEqual(["2"]);
  });

  test("similarToBookmark leaves out the bookmark itself", () => {
    const results = similarToBookmark(openWithEmbeddings(), "1", {}, 10);
    expect(results.map(r => r.id)).not.toContain("1");
    expect(results[0].id).toBe("2");
  });

  test("hybridSearch puts the top match of both lists first", () => {
    expect(hybridSearch(openWithEmbeddings(), "nvidia", vec([1, 0, 0]), {}, 10)[0].id).toBe("1");
  });

  test("hybridSearch matches any keyword, so a question still gets keyword results", () => {
    // No bookmark has both words. Bookmark 4 has no embedding, so only the keyword half can find it.
    expect(hybridSearch(openWithEmbeddings(), "fed gardening", vec([1, 0, 0]), {}, 10).map(r => r.id)).toContain("4");
  });

  test("hybridSearch keeps keyword-only matches", () => {
    // Bookmark 4 matches "fed" but has no embedding
    expect(hybridSearch(openWithEmbeddings(), "fed", vec([1, 0, 0]), {}, 10).map(r => r.id)).toContain("4");
  });

  test("embeddingStatus counts bookmarks without embeddings", () => {
    expect(embeddingStatus(openWithEmbeddings())).toEqual({ model: FIXTURE_MODEL, embedded: 4, missing: 1 });
  });

  test("semantic search without embeddings names the fix", () => {
    const db = openDatabases({ db: buildFixture().dbPath });
    expect(() => semanticSearch(db, vec([1, 0, 0]), {}, 10)).toThrow("./embed-bookmarks.sh");
  });
});

describe("topics", () => {
  function openWithTopics() {
    const { dir, dbPath } = buildFixture();
    const topicsDb = createTopicsDb(join(dir, "topics.db"), FIXTURE_ASSIGNMENTS, FIXTURE_TOPICS);
    return openDatabases({ db: dbPath, topicsDb });
  }

  test("topic filter keeps only that topic's bookmarks", () => {
    expect(ids(keywordSearch(openWithTopics(), "rate", { topic: 3 }, 10))).toEqual(["4"]);
    expect(ids(listBookmarks(openWithTopics(), { topic: 0 }, 10))).toEqual(["1", "2"]);
  });

  test("listTopics orders by size with outliers last", () => {
    expect(listTopics(openWithTopics())).toEqual([
      { topicId: 0, label: "0_nvidia_capex", size: 2, terms: ["nvidia", "capex"] },
      { topicId: 3, label: "3_rate_cuts", size: 1, terms: ["rate", "cuts"] },
      { topicId: -1, label: "outliers", size: 2, terms: [] }
    ]);
  });

  test("topic filter without topics.db names the fix", () => {
    const db = openDatabases({ db: buildFixture().dbPath });
    expect(() => listBookmarks(db, { topic: 3 }, 10)).toThrow("uv run analyze_topics.py");
  });
});
