# Voice cloning spike: making the Uno Secundo double sound like the viewer

Issue [#463](https://github.com/ford442/the_jokesters/issues/463), January 2027.

**Decision:** keep Supertonic as the double's voice and pass its lines through the **OpenVoice V2
tone converter** (34 MB, MIT, WASM, no VRAM). Where that cannot run, use the nearest Supertonic
style with a formant-safe pitch shift and a speed. The next step up is Pocket TTS or a move to
Supertonic 2; both are described under [Later](#later).

## Results

Similarity is the cosine between speaker embeddings (WeSpeaker ResNet34-LM, the model the app
already uses) of the generated lines and of *other* recordings of the same person. Each voice came
from 5 s of speech.

| Voice for the double | Similarity | Pitch error (median) | Words wrong | Extra download |
|---|---|---|---|---|
| The real person, another recording | 0.776 | | | |
| **OpenVoice V2 on Supertonic (chosen)** | **0.315** | **0.3 semitones** | 2.6 % | 34 MB |
| Pocket TTS, int8 | 0.433 | not measured | 3.1 % | 146 MB |
| Nearest style, as shipped before this spike | 0.119 | | | none |
| Nearest style, thresholds corrected | 0.139 | 1.2 semitones | 1.3 % | none |
| … plus formant-safe pitch shift (PSOLA) **(fallback)** | 0.129 | 0.5 semitones | not measured | none |
| … plus playback-rate shift | 0.090 | | | none |

- OpenVoice beat the shipped matching for 38 of 40 speakers.
- **Playback rate is the wrong tool.** It moves the formants with the pitch, and the result sounds
  like someone else. The PSOLA shift gets the pitch right at almost no cost in similarity.
- PSOLA does not raise similarity either: this judge mostly ignores pitch. It is there because
  listeners do not.
- **The old style thresholds were reversed for higher voices.** Hosted F1 speaks at about 174 Hz and
  F2 at about 219 Hz, but voices above 210 Hz were sent to F1 and lower ones to F2.

### Speed of the converter

Processing time divided by audio time, in headless Chromium on a 4-core Linux container, WASM:

| Threads | int8 (33 MB) | fp16 (64 MB) |
|---|---|---|
| 1 | 1.62 | 1.64 |
| 2 | 0.82 | 0.91 |
| 3 | 0.59 | 0.68 |

One thread is slower than real time, so cloning needs a cross-origin isolated page (which the app
sets up) and at least three cores. int8 scores the same as fp16 (0.315 and 0.312).

## Candidates

| Candidate | Fits next to the LLM? | Verdict |
|---|---|---|
| [OpenVoice V2 converter, ONNX int8](https://huggingface.co/moonbox-dev/OpenVoiceV2-ONNX) | Yes: 34 MB, WASM. MIT. | **Chosen.** Changes finished Supertonic audio, so any failure leaves a normal line to play. |
| [Pocket TTS, ONNX int8](https://huggingface.co/KevinAHM/pocket-tts-onnx) | Yes: 146 MB, WASM. CC-BY-4.0. | Best similarity measured, 0.5× real time on one native thread; not timed in a browser. It is a second complete TTS with its own tokenizer and token loop. |
| [Supertonic 2 + community style encoders](https://huggingface.co/fdemelo/open-supertonic2-pytorch) | Yes: the encoders run once per viewer. OpenRAIL-M. | Blocked, see below. |
| [Chatterbox Turbo, ONNX](https://huggingface.co/ResembleAI/chatterbox-turbo-ONNX) | No: about 560 MB at q4f16, and it needs WebGPU to be usable. MIT. | Rejected on size. Not measured. |
| [ZipVoice distill, int8](https://huggingface.co/k2-fsa/ZipVoice) | Probably: about 130 MB plus a vocoder. | Needs a transcript of the sample; its model page states no licence. Not measured. |
| [NeuTTS Air](https://huggingface.co/neuphonic/neutts-air) | No: a second language model. Apache-2.0. | Rejected on size. Not measured. |

### Why not Supertonic style encoders now

Supertonic never released the encoder that turns speech into a voice style. The community version
would be ideal: run it once, then speak at no extra cost. Three things stand in the way.

1. It targets Supertonic **2**, and we host version **1**. The style spaces are unrelated (cosine
   between same-named presets is about 0), and v2 styles make our hosted model speak garbage.
2. It exists only as pickled PyTorch modules (222 MB). Someone must export and shrink it.
3. Part of its training data is licensed for non-commercial use only.

Its four published samples scored 0.16 to 0.37 here. That is two speakers, so it only says the
range is similar to OpenVoice.

## How it was measured

- 40 speakers (20 women, 20 men) from LibriSpeech dev-clean. The first 5 s of one recording is the
  sample; the judge compares with five other recordings of that person.
- Three lines per voice, spoken by the production Supertonic weights. Converter input is the nearest
  style without a pitch shift; shifting first made no difference (0.312).
- The pitch error of the converter and of the fallback is against the sample: 20 speakers and 40
  speakers.
- "Words wrong" is Whisper base.en word error rate: 20 speakers × 3 lines for the cloned voices, the
  4 styles × 3 lines for the plain one.
- Similarity was computed with native ONNX Runtime, speed in the browser.

**Not covered:** nobody has listened to these in a blind test, LibriSpeech is cleaner than a laptop
microphone, everything is English, and nothing ran on real WebGPU hardware.

## Consent

- The only way in is the **Voice sample** button: the viewer records themselves. There is no file
  upload for voices, and there should not be one.
- The sample and the voice print stay in this browser. **Forget me** deletes both, and a new sample
  deletes the old one.
- The official OpenVoice code can watermark its output; this export leaves that out. Revisit it
  before the double's audio is offered anywhere outside the viewer's own session.

## Later

- **Pocket TTS** if 0.315 is not close enough to be fun: the largest gain available without touching
  the rest of the cast.
- **Supertonic 2** if the cast moves to it for other reasons. Export the style encoders then; cloning
  would cost nothing per line.
