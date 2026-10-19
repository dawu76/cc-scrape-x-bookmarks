import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from rerank import rerank  # noqa: E402


class StubModel:
    def __init__(self, scores):
        self.scores = scores
        self.pairs = None

    def predict(self, pairs):
        self.pairs = pairs
        return self.scores


def test_rerank_orders_by_score_and_keeps_ids_as_strings():
    model = StubModel([0.1, 0.9, 0.5])
    candidates = [
        {"id": "2111615777241530540", "text": "first"},
        {"id": "b", "text": "second"},
        {"id": "c", "text": "third"},
    ]
    result = rerank("q", candidates, model)
    assert [r["id"] for r in result] == ["b", "c", "2111615777241530540"]
    assert all(isinstance(r["id"], str) for r in result)
    assert result[0]["score"] == 0.9
    assert model.pairs == [("q", "first"), ("q", "second"), ("q", "third")]


def test_rerank_with_no_candidates_skips_the_model():
    model = StubModel([])
    assert rerank("q", [], model) == []
    assert model.pairs is None
