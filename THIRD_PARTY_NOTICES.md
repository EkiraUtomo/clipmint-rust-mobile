# Third-party software and models

Clipmint bundles these so it runs with no downloads from other sites. Each keeps its own license.

| Component | Used for | License |
| --- | --- | --- |
| [Transformers.js](https://github.com/huggingface/transformers.js) 4.3.2 | Runs Whisper in the browser | Apache-2.0 |
| [ONNX Runtime Web](https://github.com/microsoft/onnxruntime) | Model inference (WebAssembly) | MIT |
| [Whisper tiny](https://huggingface.co/Xenova/whisper-tiny) (OpenAI, ONNX export by Xenova) | Speech to text | MIT (OpenAI Whisper) |
| [MediaPipe Face Detection](https://github.com/google-ai-edge/mediapipe) | Speaker tracking | Apache-2.0 |
| Fonts from [Fontsource](https://fontsource.org): Montserrat, Poppins, Anton, Bangers, Archivo Black, Bebas Neue, Luckiest Guy, Permanent Marker | Caption styles | SIL Open Font License 1.1 |
| [Electron](https://www.electronjs.org) | Desktop apps | MIT |

Model weights in `web/packs/` are stored as base64 text parts and rebuilt in the browser by `web/packs.js`.
