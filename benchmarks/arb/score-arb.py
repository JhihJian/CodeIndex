import argparse
import json
from pathlib import Path
from agent_retrieval_bench.baseline import (
    gold_file_ranks,
    hard_negative_files,
    load_corpus_manifest,
    sample_metrics,
    summarize_details,
    target_gold_files,
)
from agent_retrieval_bench.bcy_curve import (
    CorpusFileCache,
    evaluate_sample as evaluate_bcy_sample,
)


def read_jsonl(path: Path) -> list[dict]:
    with path.open("r", encoding="utf-8") as f:
        return [json.loads(line) for line in f if line.strip()]


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--arb", default="/data/github/agent-retrieval-bench")
    parser.add_argument("--release", required=True)
    parser.add_argument("--preds", required=True)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()

    arb_root = Path(args.arb)
    samples = read_jsonl(arb_root / "data/benchmark" / args.release / "samples.jsonl")
    preds_by_id = {row["id"]: row for row in read_jsonl(Path(args.preds))}
    corpus_dir = arb_root / "data/corpus" / args.release
    manifest = load_corpus_manifest(corpus_dir)
    text_cache = CorpusFileCache(manifest)

    details = []
    bcy_8k_scores = []
    for sample in samples:
        pred = preds_by_id[sample["id"]]
        ranked_paths = pred["ranked_paths"]
        ranked_chunks = [{"path": p, "text": ""} for p in ranked_paths]
        gold = target_gold_files(sample)
        hard_neg = hard_negative_files(sample)
        metrics = sample_metrics(gold, ranked_chunks, context_budget=8000, hard_negative_files=hard_neg)
        detail_stub = {
            "sample_id": sample["id"],
            "task_type": sample["task_type"],
            "repo": sample["repo"],
            "base_commit": sample["base_commit"],
            "top_files": ranked_paths[:50],
        }
        bcy_row = evaluate_bcy_sample(detail_stub, gold, text_cache, budgets=(8000,))
        bcy_8k = bcy_row["packed"][8000]["bcy"]
        metrics["BCY@8k"] = bcy_8k
        bcy_8k_scores.append(bcy_8k)
        details.append({
            **detail_stub,
            "gold_files": gold,
            "gold_ranks": gold_file_ranks(gold, ranked_chunks),
            "metrics": metrics,
            "top_files": ranked_paths[:20],
        })

    summary = summarize_details(details)
    summary["overall"]["BCY@8k"] = sum(bcy_8k_scores) / len(bcy_8k_scores) if bcy_8k_scores else 0.0
    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(summary, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(summary["overall"], indent=2))


if __name__ == "__main__":
    main()
