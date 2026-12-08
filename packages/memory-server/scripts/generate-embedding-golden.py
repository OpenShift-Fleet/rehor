import json
from importlib.metadata import version
from pathlib import Path
from platform import python_version

from sentence_transformers import SentenceTransformer

scripts = Path(__file__).resolve().parent
fixtures = scripts.parent / "test" / "fixtures"
manifest = json.loads((scripts / "model-manifest.json").read_text(encoding="utf-8"))
texts = json.loads((fixtures / "embedding-texts.json").read_text(encoding="utf-8"))
model = SentenceTransformer(manifest["repo"], revision=manifest["revision"], device="cpu")
metadata = {
    "repo": manifest["repo"],
    "revision": manifest["revision"],
    "device": "cpu",
    "python": python_version(),
    "packages": {
        name: version(name)
        for name in ("sentence-transformers", "transformers", "torch", "tokenizers", "huggingface-hub", "numpy")
    },
}
rows = []
for text in texts:
    vector = [float(f"{value:.8g}") for value in model.encode(text).tolist()]
    rows.append(json.dumps({"text": text, "vector": vector}, ensure_ascii=False, separators=(",", ":")))

(fixtures / "embedding-golden.json").write_text(
    '{\n  "metadata": ' + json.dumps(metadata) + ',\n  "cases": [\n    ' + ",\n    ".join(rows) + "\n  ]\n}\n",
    encoding="utf-8",
)
