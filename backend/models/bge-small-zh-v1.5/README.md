---
base_model: BAAI/bge-small-zh-v1.5
library_name: transformers.js
---

Neko bundles the quantized ONNX model, tokenizer and tokenizer configuration from
[Xenova/bge-small-zh-v1.5 at 75c43b0](https://huggingface.co/Xenova/bge-small-zh-v1.5/tree/75c43b069aac4d136ba6bc1122f995fedcfd2781).
The original [BAAI Chinese encoder](https://huggingface.co/BAAI/bge-small-zh-v1.5)
is MIT licensed. The model here is the upstream file `onnx/model_quantized.onnx`.
Neko verifies all three assets by SHA-256 in `semanticWorker.mjs` before loading.
Neko uses local ONNX Runtime Web on the CPU, CLS pooling and L2 normalization.
It does not download assets at inference time. The example below is from the upstream model card.

## Usage (Transformers.js)

If you haven't already, you can install the [Transformers.js](https://huggingface.co/docs/transformers.js) JavaScript library from [NPM](https://www.npmjs.com/package/@huggingface/transformers) using:
```bash
npm i @huggingface/transformers
```

**Example:** Run feature extraction.

```js
import { pipeline } from '@huggingface/transformers';

const extractor = await pipeline('feature-extraction', 'Xenova/bge-small-zh-v1.5');
const output = await extractor('This is a simple test.');
```

Note: Having a separate repo for ONNX weights is intended to be a temporary solution until WebML gains more traction. If you would like to make your models web-ready, we recommend converting to ONNX using [🤗 Optimum](https://huggingface.co/docs/optimum/index) and structuring your repo like this one (with ONNX weights located in a subfolder named `onnx`).
