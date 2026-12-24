# The quick handwriting reader

`encoder.onnx` and `decoder.onnx` read handwritten maths in the browser edition (`client/src/math-reader-quick-worker.js`).

- **Model:** BTTR, from *Handwritten Mathematical Expression Recognition with Bidirectionally Trained Transformer* by Wenqi Zhao, Liangcai Gao, Zuoyu Yan, Shuai Peng, Lin Du and Ziyin Zhang (2021), https://arxiv.org/abs/2105.02412
- **Source:** https://github.com/Green-Wood/BTTR at `43cabd43a3447ed62900182826325bd8810b9238`, with the weights its author published there as the release file `pretrained-2014.ckpt` (SHA-256 `003d8b06ac281f60487565e04bfd065063827e36a656878a2fa71a349145f455`).
- **Licence:** MIT, copied unchanged in [LICENSE](LICENSE). The model learned from the CROHME handwriting set.
- **Changes:** converted to ONNX and stored with 8-bit weights by [convert.py](convert.py). Nothing was trained.

Measured on whole formulas read exactly right:

| Test | Quick reader | Accurate reader (TexTeller, 256 MB) |
|---|---|---|
| 150 formulas the board can solve or plot, from the MathWriting test set, drawn by the board | 51% | 83% |
| 250 pictures from CROHME 2019 | 59% | not measured |

That is why its reading is always shown to be checked. After changing either file, raise `KEPT` in the worker so browsers fetch the new one.
