import { test, expect, describe } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, mkdirSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { buildDatabase } from "../build-db.ts";
import { toFtsQuery, rankScore, keywordSearch, listBookmarks } from "../bookmark-query.ts";

function bookmark(id: string, username: string, text: string, created: string, captured: string, extra: object = {}) {
  return {
    id, url: `https://x.com/${username}/status/${id}`, username, displayName: username.toUpperCase(),
    isVerified: false, text, timestamp: created,
    metrics: { replies: 0, retweets: 0, likes: 0, bookmarks: 0, views: 0 },
    media: [], isRetweet: false, isQuoteTweet: false, quotedTweet: null,
    capturedAt: captured, source: "graphql-api",
    ...extra
  };
}

const metrics = (likes: number, views = 0) => ({ replies: 0, retweets: 0, likes, bookmarks: 0, views });

export const FIXTURE = [
  bookmark("1", "alice", "Nvidia capex keeps rising $NVDA", "2026-03-31T23:00:00.000Z", "2026-10-01T00:00:00.000Z", {
    metrics: metrics(5000, 90000),
    media: [{ id: "p1", type: "photo", url: "https://pbs.twimg.com/media/p1.jpg" }]
  }),
  bookmark("2", "bob", "crypto and nvidia", "2026-04-02T00:00:00.000Z", "2026-04-03T00:00:00.000Z", {
    metrics: metrics(10), isQuoteTweet: true, quotedTweet: { id: "9", username: "q", text: "rate cuts coming" }
  }),
  bookmark("3", "carol", "AT&T it's covid-19 news about semiconductors", "2026-01-15T00:00:00.000Z", "2026-01-16T00:00:00.000Z", {
    metrics: metrics(300),
    media: [{ id: "v1", type: "video", url: "https://pbs.twimg.com/media/v1.jpg" }]
  }),
  bookmark("4", "dave", "Fed rate cuts are coming", "2026-02-01T00:00:00.000Z", "2026-02-02T00:00:00.000Z", {
    metrics: metrics(50)
  }),
  bookmark("5", "alice", "unrelated gardening", "2026-05-01T00:00:00.000Z", "2026-05-02T00:00:00.000Z", {
    metrics: metrics(1)
  })
];

// Builds a bookmarks.db from bookmark objects and returns its path
export function buildFixture(bookmarks: object[] = FIXTURE) {
  const dir = mkdtempSync(join(tmpdir(), "bm-query-"));
  const input = join(dir, "latest.json");
  const media = join(dir, "media");
  mkdirSync(media);
  writeFileSync(input, JSON.stringify({ bookmarks }));
  const dbPath = join(dir, "bookmarks.db");
  buildDatabase(input, dbPath, media);
  return { dir, dbPath };
}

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
});
