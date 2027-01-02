# Engines, models and native parts by role

Used by `/ciao-upkeep` § 1. One row per job that another project could do
better. `scripts/upstream_pins.py` finds the pins in the code and fails when one
has no row here, or when a row names something no longer used. The first
column after the role must name every pin in backticks (`*` is allowed).

- **Measure** is what a replacement has to beat, on the slowest device we support.
- **Compared** is when alternatives were last searched, and the result. Replace
  it on the next search. Published speeds are not our measurements.

| Role | Uses | Measure | Compared |
|---|---|---|---|
| **Text to speech** | `gradium/phonon-*`, `gradium-ai/xn-ptts`, `xn` | Time to first audio, seconds of audio per second, memory, app size, sound quality, languages. Run `mac/Phonon/examples/speed.rs`. Baseline 2027-01-01, M4, macOS 27, Toby Q8: 4 to 6 ms to first audio, 58 to 63x real time, about 275 MB. Phones not measured. | 2027-01-01. Measured on the M4: xn-ptts `260b0dc4` with xn 0.2.17 is 2 to 6% faster and uses about 37% less memory (174 MB); v0.10.2 is no faster. `try` that decoder for memory, after a listening check. Mac speed is no reason to switch engine; a candidate must win on languages, sound or phones. Published figures only: [Kitten TTS 2 Mini](https://huggingface.co/KittenML/kitten-tts-2-mini), Apache-2.0, all app languages, no published speed, Turkish needs GPL espeak-ng. `no`: other Phonon 31M packagings, same model. |
| **Speech to text** | `FluidVoice-Labs/fluid-speech-pro-*`, `Sporer/sherpa-onnx-cohere-transcribe-2.0-nano-int4`, `altic-dev/FluidAudio`, `k2-fsa/sherpa-onnx` | Word error rate in all app languages, time from Stop to text, memory, download size. Measure with `python -m evals dictation`. | 2027-01-02, one speaker, 39 recordings, Mac. Wrong words English/Italian: Cohere Nano 24/305 and 12/292, Fluid Speech Pro 29/305 and 21/292, Apple 37/305 English. Nano was added beside Fluid: smaller, slower (0.3 s against 0.05 s), no Turkish. Android uses another 4-bit build of Nano (21/305 and 16/292, run on a Mac); phones not measured. |
| **End of turn** | `aufklarer/Smart-Turn-v3.2-CoreML` | Cut-offs and missed endings on the same recordings, delay, languages | 2027-01-01, published figures only. `try`: [smart-turn-streaming](https://huggingface.co/OpenHRI/smart-turn-streaming), BSD-2, 23 languages, no Core ML port; also test a plain silence timeout. `watch`: Alkove Cue, English only. `no`: ISSEN-EOT, 1.9 GB. |
| **Voice activity** | `FluidInference/silero-vad-coreml` | Missed speech and false starts in noise, CPU use | 2027-01-01, published figures only. `try`: [Silero 6.3](https://github.com/snakers4/silero-vad/releases/tag/v6.3), MIT, vendor claims a shorter end-of-speech delay; no Core ML port found. |
| **Mac updates** | `sparkle-project/Sparkle` | Security advisories, update and relaunch behaviour | never |
| **Bundled Python and installer** | `astral-sh/python-build-standalone`, `astral-sh/uv` | Security fixes, bundle size, engine start time | never |
