import { test, expect } from "bun:test";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { queryText } from "../bookmark-query.ts";
import {
  buildFixture, createEmbeddingsDb, createTopicsDb, FIXTURE_ASSIGNMENTS, FIXTURE_MODEL, FIXTURE_TOPICS, FIXTURE_VECTORS
} from "./db-fixtures.ts";

// A fixture bookmarks.db plus embeddings.db, and a fake llm that records its
// arguments and always returns [1,0,0]
function setup() {
  const { dir, dbPath } = buildFixture();
  const embeddingsDb = createEmbeddingsDb(join(dir, "embeddings.db"), FIXTURE_MODEL, FIXTURE_VECTORS);
  const fakeLlm = join(dir, "fake-llm.sh");
  const argsFile = join(dir, "llm-args.txt");
  writeFileSync(fakeLlm, `#!/bin/sh\nprintf '%s\\n' "$@" > "$ARGS_FILE"\necho '[1,0,0]'\n`);
  chmodSync(fakeLlm, 0o755);
  const paths = ["--db", dbPath, "--embeddings-db", embeddingsDb, "--topics-db", join(dir, "topics.db")];
  return { dir, dbPath, embeddingsDb, fakeLlm, argsFile, paths };
}

function run(args: string[], env: Record<string, string> = {}) {
  const proc = Bun.spawnSync(["bun", "search-bookmarks.ts", ...args], {
    cwd: import.meta.dir + "/..", env: { ...process.env, ...env }
  });
  return { code: proc.exitCode, stdout: proc.stdout.toString(), stderr: proc.stderr.toString() };
}

const jsonLines = (stdout: string) => stdout.trim().split("\n").map(line => JSON.parse(line));

test("keyword search prints matching URLs", () => {
  const { paths } = setup();
  const result = run(["nvidia", ...paths]);
  expect(result.code).toBe(0);
  expect(result.stdout).toContain("https://x.com/alice/status/1");
  expect(result.stdout).toContain("@alice ♥5000");
});

test("--json prints one result per line", () => {
  const { paths } = setup();
  const lines = jsonLines(run(["nvidia", "--json", ...paths]).stdout);
  expect(lines.length).toBe(2);
  for (const line of lines) expect(typeof line.id).toBe("string");
});

test("filters reach the search", () => {
  const { paths } = setup();
  expect(jsonLines(run(["nvidia", "--json", "--min-likes", "100", ...paths]).stdout).map(r => r.id)).toEqual(["1"]);
});

test("no query lists bookmarks newest first", () => {
  const { paths } = setup();
  expect(jsonLines(run(["--json", "--limit", "2", ...paths]).stdout).map(r => r.id)).toEqual(["5", "2"]);
});

test("--semantic ranks by the query embedding", () => {
  const { paths, fakeLlm, argsFile } = setup();
  const result = run(["anything", "--semantic", "--json", ...paths], { LLM_BIN: fakeLlm, ARGS_FILE: argsFile });
  expect(result.code).toBe(0);
  expect(jsonLines(result.stdout)[0].id).toBe("1");
});

test("adds the BGE query prefix", () => {
  const { paths, fakeLlm, argsFile } = setup();
  run(["rate cuts", "--semantic", ...paths], { LLM_BIN: fakeLlm, ARGS_FILE: argsFile });
  const args = readFileSync(argsFile, "utf8").trim().split("\n");
  expect(args.slice(0, 3)).toEqual(["embed", "-m", FIXTURE_MODEL]);
  expect(args[args.indexOf("-c") + 1]).toBe("Represent this sentence for searching relevant passages: rate cuts");
});

test("queryText leaves other models' queries alone", () => {
  expect(queryText("some/other-model", "rate cuts")).toBe("rate cuts");
});

test("--like finds similar bookmarks without calling llm", () => {
  const { paths } = setup();
  const result = run(["--like", "1", "--json", ...paths], { LLM_BIN: "/nonexistent" });
  expect(result.code).toBe(0);
  expect(jsonLines(result.stdout)[0].id).toBe("2");
});

test("--hybrid combines keyword and semantic results", () => {
  const { paths, fakeLlm, argsFile } = setup();
  const result = run(["nvidia", "--hybrid", "--json", ...paths], { LLM_BIN: fakeLlm, ARGS_FILE: argsFile });
  expect(jsonLines(result.stdout)[0].id).toBe("1");
});

// A fake llm that appends one line per call, so a test can count calls
function countingLlm(dir: string) {
  const bin = join(dir, "counting-llm.sh");
  const callsFile = join(dir, "llm-calls.txt");
  writeFileSync(bin, `#!/bin/sh\necho call >> "${callsFile}"\necho '[1,0,0]'\n`);
  chmodSync(bin, 0o755);
  const calls = () => existsSync(callsFile) ? readFileSync(callsFile, "utf8").trim().split("\n").length : 0;
  return { bin, calls };
}

test("a repeated query reuses the cached embedding", () => {
  const { dir, paths } = setup();
  const llm = countingLlm(dir);
  const first = run(["rate cuts", "--semantic", "--json", ...paths], { LLM_BIN: llm.bin });
  const second = run(["rate cuts", "--semantic", "--since", "2026-01-01", "--json", ...paths], { LLM_BIN: llm.bin });
  expect(second.code).toBe(0);
  expect(llm.calls()).toBe(1);
  expect(jsonLines(second.stdout)[0].id).toBe(jsonLines(first.stdout)[0].id);
  expect(existsSync(join(dir, "query-cache.db"))).toBe(true);
});

test("a different query calls llm again", () => {
  const { dir, paths } = setup();
  const llm = countingLlm(dir);
  run(["rate cuts", "--semantic", ...paths], { LLM_BIN: llm.bin });
  run(["nvidia", "--hybrid", ...paths], { LLM_BIN: llm.bin });
  expect(llm.calls()).toBe(2);
});

test("warns about bookmarks without embeddings", () => {
  const { paths, fakeLlm, argsFile } = setup();
  const result = run(["anything", "--semantic", ...paths], { LLM_BIN: fakeLlm, ARGS_FILE: argsFile });
  expect(result.stderr).toContain("1 bookmarks have no embedding yet. Run ./embed-bookmarks.sh");
});

test("--semantic without an embeddings db names the fix", () => {
  const { dir, dbPath, fakeLlm, argsFile } = setup();
  const result = run(["anything", "--semantic", "--db", dbPath, "--embeddings-db", join(dir, "missing.db")],
    { LLM_BIN: fakeLlm, ARGS_FILE: argsFile });
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("./embed-bookmarks.sh");
});

test("--semantic without llm installed names the fix", () => {
  const { paths } = setup();
  const result = run(["anything", "--semantic", ...paths], { LLM_BIN: "/nonexistent" });
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("uv tool install llm");
});

test("a query of only excluded terms fails with one line, no stack trace", () => {
  const { paths } = setup();
  const result = run([...paths, "--", "-crypto"]);
  expect(result.code).toBe(1);
  expect(result.stderr.trim().split("\n").length).toBe(1);
  expect(result.stderr).toContain("❌");
  expect(result.stderr).not.toMatch(/^\s+at /m);
});

test("a missing database names the fix", () => {
  const { dir } = setup();
  const result = run(["nvidia", "--db", join(dir, "nope.db")]);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("bun build-db.ts");
});

// A fake reranker that scores candidates in reverse input order and records how many it got
function fakeReranker(dir: string) {
  const bin = join(dir, "fake-rerank.ts");
  const countFile = join(dir, "rerank-count.txt");
  writeFileSync(bin, `#!/usr/bin/env bun
const input = JSON.parse(await Bun.stdin.text());
await Bun.write(${JSON.stringify(countFile)}, String(input.candidates.length));
console.log(JSON.stringify(input.candidates.map((c, i) => ({ id: c.id, score: i })).reverse()));
`);
  chmodSync(bin, 0o755);
  return { bin, countFile };
}

// FIXTURE matches for "nvidia OR fed": bookmarks 1, 2 and 4
test("--rerank reorders by the reranker's scores", () => {
  const { dir, paths } = setup();
  const { bin } = fakeReranker(dir);
  const plain = jsonLines(run(["nvidia OR fed", "--json", ...paths]).stdout).map(r => r.id);
  const reranked = jsonLines(run(["nvidia OR fed", "--rerank", "--json", ...paths], { RERANK_BIN: bin }).stdout);
  expect(reranked.map(r => r.id)).toEqual([...plain].reverse());
  expect(reranked.map(r => r.score)).toEqual([2, 1, 0]);
});

test("--rerank sends a larger pool than the limit", () => {
  const { dir, paths } = setup();
  const { bin, countFile } = fakeReranker(dir);
  const result = run(["nvidia OR fed", "--rerank", "--limit", "2", "--json", ...paths], { RERANK_BIN: bin });
  expect(readFileSync(countFile, "utf8")).toBe("3");
  expect(jsonLines(result.stdout).length).toBe(2);
});

test("--rerank without a query fails", () => {
  const { paths } = setup();
  const result = run(["--rerank", ...paths]);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("needs a search query");
});

test("a failing reranker reports its last error line", () => {
  const { dir, paths } = setup();
  const bin = join(dir, "broken-rerank.sh");
  writeFileSync(bin, "#!/bin/sh\necho 'boom' >&2\nexit 2\n");
  chmodSync(bin, 0o755);
  const result = run(["nvidia", "--rerank", ...paths], { RERANK_BIN: bin });
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("Reranking failed: boom");
});

test("a missing RERANK_BIN is named in the error", () => {
  const { paths } = setup();
  const result = run(["nvidia", "--rerank", ...paths], { RERANK_BIN: "/nonexistent-rerank" });
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("/nonexistent-rerank could not be run");
  expect(result.stderr).not.toContain("uv");
});

test("--topic filters to one topic", () => {
  const { dir, dbPath, embeddingsDb } = setup();
  const topicsDb = createTopicsDb(join(dir, "topics.db"), FIXTURE_ASSIGNMENTS, FIXTURE_TOPICS);
  const result = run(["--topic", "0", "--json", "--db", dbPath, "--embeddings-db", embeddingsDb, "--topics-db", topicsDb]);
  expect(jsonLines(result.stdout).map(r => r.id).sort()).toEqual(["1", "2"]);
});

test("--list-topics prints one line per topic", () => {
  const { dir, dbPath } = setup();
  const topicsDb = createTopicsDb(join(dir, "topics.db"), FIXTURE_ASSIGNMENTS, FIXTURE_TOPICS);
  const result = run(["--list-topics", "--db", dbPath, "--topics-db", topicsDb]);
  expect(result.stdout.trim().split("\n")).toEqual(["0  2  nvidia, capex", "3  1  rate, cuts", "-1  2"]);
});

test("--topic without a topics db names the fix", () => {
  const { paths } = setup();
  const result = run(["--topic", "3", ...paths]);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("uv run analyze_topics.py");
});

test("an unquoted -word suggests quoting the query", () => {
  const { paths } = setup();
  const result = run(["nvidia", "-crypto", ...paths]);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain('To exclude a word, quote the whole query: bun search-bookmarks.ts "nvidia -crypto"');
});

test("--limit must be a positive whole number", () => {
  const { paths } = setup();
  for (const limit of ["-1", "0", "1.5"]) {
    const result = run([`--limit=${limit}`, ...paths]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("--limit needs a positive whole number");
  }
});

test("dates must be YYYY-MM-DD", () => {
  const { paths } = setup();
  for (const flag of ["--since", "--until", "--saved-since", "--saved-until"]) {
    const result = run([flag, "2026-1-5", ...paths]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`${flag} needs a date like 2026-01-31`);
  }
});

// FIXTURE tweet months: 3 → 2026-01, 4 → 2026-02, 1 → 2026-03, 2 → 2026-04, 5 → 2026-05
test("--count-by month counts matches per month and fills empty months", () => {
  const { paths } = setup();
  const result = run(["nvidia OR semi*", "--count-by", "month", ...paths]);
  expect(result.code).toBe(0);
  expect(result.stdout.trim().split("\n").map(line => line.split(/\s+/).slice(0, 2).join(" "))).toEqual([
    "2026-01 1", "2026-02 0", "2026-03 1", "2026-04 1"
  ]);
});

test("--count-by applies filters and prints JSON", () => {
  const { paths } = setup();
  const result = run(["--count-by", "year", "--from", "alice", "--json", ...paths]);
  expect(jsonLines(result.stdout)).toEqual([{ period: "2026", count: 2 }]);
});

test("--count-by rejects other modes and values", () => {
  const { paths } = setup();
  const semantic = run(["x", "--semantic", "--count-by", "month", ...paths]);
  expect(semantic.code).toBe(1);
  expect(semantic.stderr).toContain("--count-by works with keyword search or filters only");
  const bad = run(["--count-by", "week", ...paths]);
  expect(bad.code).toBe(1);
  expect(bad.stderr).toContain('--count-by must be month or year, got "week"');
});
