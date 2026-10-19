# /// script
# requires-python = ">=3.11,<3.14"
# dependencies = ["sentence-transformers>=3"]
# ///
"""Rescores search candidates with a cross-encoder, which reads the query and
each bookmark together. search-bookmarks.ts --rerank calls this once per search.

stdin:  {"query": str, "candidates": [{"id": str, "text": str}], "model": str?}
stdout: [{"id": str, "score": float}], best first
"""
import json
import sys

DEFAULT_MODEL = "BAAI/bge-reranker-base"


def load_model(name: str):
    from sentence_transformers import CrossEncoder

    return CrossEncoder(name, max_length=512)


def rerank(query: str, candidates: list[dict], model) -> list[dict]:
    if not candidates:
        return []
    scores = model.predict([(query, c["text"]) for c in candidates])
    ranked = [{"id": str(c["id"]), "score": float(s)} for c, s in zip(candidates, scores)]
    return sorted(ranked, key=lambda r: r["score"], reverse=True)


def main() -> None:
    request = json.load(sys.stdin)
    candidates = request.get("candidates", [])
    model = load_model(request.get("model") or DEFAULT_MODEL) if candidates else None
    json.dump(rerank(request["query"], candidates, model), sys.stdout)


if __name__ == "__main__":
    main()
