# MediaPipe Face Landmarker (self-hosted)

Used by the Proportions check (`js/landmarks.js`). Loaded lazily, only when a proportions check is first requested; never on page load. Everything runs in the browser (WebAssembly, CPU); images never leave the device.

- **@mediapipe/tasks-vision 0.10.21**, Apache-2.0 (Google). Licence text: `LICENSE` in this folder (the standard Apache 2.0 text).
- **face_landmarker.task** (float16), Apache-2.0 (Google), stored at `models/face/face_landmarker.task`.

## Sources

| File | Source |
| --- | --- |
| `vision_bundle.mjs`, `wasm/vision_wasm_internal.js`, `wasm/vision_wasm_internal.wasm`, `wasm/vision_wasm_nosimd_internal.js`, `wasm/vision_wasm_nosimd_internal.wasm` | npm package `@mediapipe/tasks-vision@0.10.21` (`https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.21/`, files `vision_bundle.mjs` and `wasm/*`) |
| `../../models/face/face_landmarker.task` | `https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task` |

These are the standard upstream locations; the benchmark folder did not record where its copy was fetched from, so the SHA256 values below (of the files actually tested) are the reference. The files were taken unchanged from the copies used in the benchmark (the tested files). The browser picks the SIMD or the no-SIMD wasm build itself.

## SHA256 and sizes

| File | Bytes | SHA256 |
| --- | ---: | --- |
| `vision_bundle.mjs` | 137,735 | 40F4123DFCD75CFA58ADD046919CC6F52FDE66F009FF582997C09BA54C6BA27C |
| `wasm/vision_wasm_internal.js` | 204,284 | 4A97E2520BA506C680ECD6BA6ACFB146888AFA0E2746D57F205352BC6EBB82EB |
| `wasm/vision_wasm_internal.wasm` | 9,574,032 | F00EC4731FAA23B3E714D00E88D4D10E2DF5C0A427D3A2B4AE6E3526FDD14EF7 |
| `wasm/vision_wasm_nosimd_internal.js` | 204,137 | 927DEF7B465C51B86E4B3060F93646ACA4E27121F4B8FC0483786E407EA9CF1F |
| `wasm/vision_wasm_nosimd_internal.wasm` | 9,448,638 | 3821EA9B1F7FB8C549EF2A064EF5C85750BF375C545A49FD6EEA0DF44A95F1F4 |
| `models/face/face_landmarker.task` | 3,758,596 | 64184E229B263107BC2B804C6625DB1341FF2BB731874B0BCC2FE6544E0BC9FF |

A browser downloads the bundle, one wasm pair (about 9.8 MB) and the model (3.8 MB): roughly 13.5 MB once, then from the HTTP cache. Each file is under 25 MB (GitHub's web upload limit); the largest is 9.6 MB.

## Body, hand and outline models (phase 3)

Loaded lazily by `js/landmarks-body.js`, each only when its mode is first used (never on page load). All four are **Apache-2.0** (Google), confirmed from the Google model cards on 2026-11-18 (the card PDFs themselves are not redistributed here; the Apache licence text is `LICENSE` in this folder, the same licence as the bundle). Files are the unchanged float16 builds from Google's model store.

| File (in this repo) | Bytes | SHA256 | Source | Licence evidence |
| --- | ---: | --- | --- | --- |
| `models/pose/pose_landmarker_full.task` | 9,398,198 | 4EAA5EB7A98365221087693FCC286334CF0858E2EB6E15B506AA4A7ECDCEC4AD | `https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_full/float16/latest/pose_landmarker_full.task` | Model card "BlazePose GHUM 3D", p. 2: "LICENSED UNDER Apache License, Version 2.0" (`https://storage.googleapis.com/mediapipe-assets/Model%20Card%20BlazePose%20GHUM%203D.pdf`) |
| `models/pose/pose_landmarker_lite.task` | 5,777,746 | 59929E1D1EE95287735DDD833B19CF4AC46D29BC7AFDDBBF6753C459690D574A | `https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/latest/pose_landmarker_lite.task` | same BlazePose GHUM 3D card (one card for lite, full and heavy) |
| `models/hand/hand_landmarker.task` | 7,819,105 | FBC2A30080C3C557093B5DDFC334698132EB341044CCEE322CCF8BCF3607CDE1 | `https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/latest/hand_landmarker.task` | Model card "Hand Tracking (Lite_Full) with Fairness Oct 2021", p. 2: "LICENSED UNDER Apache License, Version 2.0" (`https://storage.googleapis.com/mediapipe-assets/Model%20Card%20Hand%20Tracking%20(Lite_Full)%20with%20Fairness%20Oct%202021.pdf`) |
| `models/segment/selfie_segmenter.tflite` | 249,537 | 191AC9529AE506EE0BEEFA6B2C945A172DAB9D07D1E802A290A4E4038226658B | `https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_segmenter/float16/latest/selfie_segmenter.tflite` | Model card "MediaPipe Selfie Segmentation" (May 6, 2021): "LICENSED UNDER Apache License, Version 2.0" (`https://storage.googleapis.com/mediapipe-assets/Model%20Card%20MediaPipe%20Selfie%20Segmentation.pdf`) |

Not vendored on purpose: `pose_landmarker_heavy.task` (30.7 MB, over GitHub's 25 MB web-upload limit and not needed), `deeplab_v3.tflite` (the licence is only indirectly evidenced, via a Kaggle page, and the file has no model card), the interactive segmenter and the multiclass selfie model.

Download cost (once per browser cache): pose full 9.4 MB (lite 5.8 MB as the fallback) + bundle and one wasm pair (shared with the face check), hand 7.8 MB, person mask 0.25 MB. Each file is under 25 MB; the largest is 9.6 MB.