# /// script
# requires-python = ">=3.11,<3.14"
# dependencies = ["sentence-transformers>=3"]
# ///
"""Times embedding models on a fixed random sample of real passages and scales
the result to the whole passages table. See docs/embedding-models.md.

    uv run bench_embeddings.py [--db ./data/bookmarks.db] [--sample 1000] [MODEL ...]
"""
import argparse
import random
import sqlite3
import time

from sentence_transformers import SentenceTransformer

DEFAULT_MODELS = ["BAAI/bge-small-en-v1.5", "BAAI/bge-base-en-v1.5", "BAAI/bge-large-en-v1.5"]


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("models", nargs="*", default=DEFAULT_MODELS, help="Hugging Face model IDs")
    parser.add_argument("--db", default="./data/bookmarks.db")
    parser.add_argument("--sample", type=int, default=1000)
    args = parser.parse_args()

    db = sqlite3.connect(f"file:{args.db}?mode=ro", uri=True)
    passages = [r[0] for r in db.execute("SELECT content FROM passages")]
    total = len(passages)
    sample = random.Random(42).sample(passages, min(args.sample, total))
    print(f"{total} passages; sample of {len(sample)}, mean {sum(map(len, sample)) / len(sample):.0f} chars "
          f"(all: {sum(map(len, passages)) / total:.0f})", flush=True)

    for name in args.models:
        # The first construction may download the model; time a second load separately
        SentenceTransformer(name)
        started = time.perf_counter()
        model = SentenceTransformer(name)
        load = time.perf_counter() - started

        model.encode(sample[:64], batch_size=64)  # warm-up
        started = time.perf_counter()
        model.encode(sample, batch_size=64)
        encode = time.perf_counter() - started

        full = encode / len(sample) * total
        # Renamed in sentence-transformers 5
        dims = getattr(model, "get_embedding_dimension", model.get_sentence_embedding_dimension)()
        print(f"{name}: device {model.device}, dims {dims}, "
              f"load {load:.1f}s, {len(sample) / encode:.0f} passages/s, full run ≈ {full / 60:.1f} min",
              flush=True)
        del model


if __name__ == "__main__":
    main()
