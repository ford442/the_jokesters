# Personality records

A **personality record** is a small JSON file describing *how* someone talks — sentence length,
punctuation habits, fillers, catchphrases — plus a "brain" descriptor that seeds a 32×32×32
tensor field. One format is shared by:

| Project | Uses it for |
|---------|-------------|
| the_jokesters | User impersonation mode (writes/reads the user's record); style constraints for any performer |
| [ford442/brain_viz](https://github.com/ford442/brain_viz) | `brain.profile` → `visualizerAPI.setNeuromodulatorParams`; `brain.tensor` → initial field activity |
| [ford442/weeks_on_fire](https://github.com/ford442/weeks_on_fire) | Character personality tensors (`kind: "character"`) |

- **JSON Schema:** [`docs/schemas/personality-record.v1.schema.json`](./schemas/personality-record.v1.schema.json)
  (draft 2020-12, generated from the zod schema — regenerate with
  `npx tsx scripts/generate-personality-schema.ts`; `tests/unit/personalityRecord.test.ts` fails when it is stale).
- **Code:** `src/personality/` — `styleFeatures.ts` (extraction + merge + embedding),
  `brainSeed.ts` (style → brain mapping, seed volume), `personalityRecord.ts` (schema, build/update,
  style instruction), `personalityRecordStore.ts` (persistence).

## Format (version 1)

```jsonc
{
  "format": "personality-record",
  "version": 1,
  "id": "user-default",              // slug: ^[a-z0-9][a-z0-9_-]{0,63}$ — also the storage key
  "kind": "user",                    // "user" | "agent" | "character"
  "name": "Sam",
  "source": { "app": "the_jokesters", "ref": "user_impersonation" },   // optional
  "createdAt": 1765900000000, "updatedAt": 1765900000000,               // ms since epoch
  "persona": "…",                    // optional, ≤ 600 chars (agents / characters)
  "style": {                         // mergeable aggregate — never raw lines
    "sampleCount": 4, "wordCount": 41, "sentenceCount": 8,
    "avgSentenceWords": 5.1, "sentenceWordsStdev": 2.3, "avgWordLength": 4.1, "typeTokenRatio": 0.58,
    "questionRate": 0.12, "exclamationRate": 0.38,   // per sentence
    "ellipsisRate": 0.25, "lowercaseRate": 0.75,     // per line
    "emojiRate": 0.02, "shoutRate": 0.07, "contractionRate": 0, "fillerRate": 0.27, "digitRate": 0.02, // per word
    "fillers":        [{ "text": "honestly", "count": 4 }],
    "catchphrases":   [{ "text": "no way", "count": 3 }],
    "signatureWords": [{ "text": "happened", "count": 2 }]
  },
  "embedding": [0.2, 0.23, …],       // 13 values in [0,1], axis order below
  "brain": {
    "regions":        { "frontal": 0.31, "occipital": 0.45, "temporal": 0.40, "parietal": 0.25 },   // [0,1]
    "neuromodulators":{ "dopamine": 0.28, "serotonin": 0.24, "acetylcholine": 0.22, "gaba": 0.27 }, // sums to 1
    "profile": {                     // a brain_viz NeuromodulatorProfile, verbatim field names
      "name": "Sam (personality)", "color": "#ffaa00",
      "diffusionRate": 0.128, "decayRate": 0.924, "pulseSaturation": 0.982, "trailLength": 1.239,
      "retentionBias": { "frontal": 0.386, "occipital": 0.116, "temporal": 0.353, "parietal": 0.058 }
    },
    "tensor": {
      "dim": 32,
      "seed": 567341541,             // uint32
      "index": "z*dim*dim+y*dim+x",
      "volume": { "encoding": "u8-base64", "data": "…" }   // optional, dim³ bytes
    }
  },
  "sampling": { "temperature": 0.76, "top_p": 0.91 }     // optional LLM hint
}
```

### Embedding axes

Order is part of version 1 (`STYLE_AXES` in `styleFeatures.ts`). New axes are appended with a
version bump; existing ones are never reordered.

| # | Axis | From |
|---|------|------|
| 0 | verbosity | avg words / sentence ÷ 25 |
| 1 | variability | sentence-length stdev ÷ 12 |
| 2 | wordLength | (avg word length − 3) ÷ 4 |
| 3 | lexicalRichness | type/token ratio |
| 4 | inquisitive | question rate |
| 5 | exclamatory | exclamation rate |
| 6 | trailing | ellipsis rate |
| 7 | emoji | emoji / word × 10 |
| 8 | shouting | ALL-CAPS words / word × 10 |
| 9 | casual | lines starting lowercase |
| 10 | contractions | contractions / word × 8 |
| 11 | fillers | fillers / word × 10 |
| 12 | numeric | numeric words / word × 10 |

All values clamp to [0, 1].

### Brain mapping

An artistic heuristic, not neuroscience — what matters is that it is stable and bounded.

- **Regions** (brain_viz §3.4 zones): frontal ← questions, vocabulary, variability; occipital ←
  emoji, exclamations, caps; temporal ← fillers, contractions, verbosity; parietal ← numbers, long words.
- **Neuromodulators**: dopamine ← excitable text; serotonin ← long, calm, trailing sentences;
  acetylcholine ← inquisitive, precise vocabulary; GABA ← terse, flat text. Normalised to sum 1.
- **Profile**: brain_viz `DEFAULT_PROFILES` blended by the neuromodulator mix, then each lobe's
  `retentionBias` nudged by `(regionWeight − 0.5)`. Always within brain_viz's slider ranges
  (diffusion 0–0.5, decay 0.8–1, pulse 0–3, trail 0–5, retention −1–2), so it can be applied as-is.

### Tensor seed

`brain.tensor` follows brain_viz `docs/tensor-physics.md`: voxel index `z·dim² + y·dim + x`, world
position `((i / dim)·2 − 1)·1.6`, activity in [0, 1] (`byte / 255`). The volume is 0 outside a
brain-shaped ellipsoid; inside it each voxel takes its lobe's region weight (0.25 for unlabelled
tissue, lobes by brain_viz's procedural-atlas rules — `wz > 0.5` frontal, `wz < −0.5` occipital,
`|wx| > 0.8` temporal, `wy > 0.6` parietal), times `0.6 + 0.4·noise(seed, index)`.

`volume` is usually omitted (it is ~44 KB of base64): a consumer rebuilds it bit-exactly from
`seed` + `regions` with `buildSeedVolume` (port the ~30 lines, or import from
`src/personality/brainSeed.ts`). `seed` is FNV-1a over the embedding quantised to bytes, so the
same style always gives the same field.

**brain_viz loader sketch:**

```js
visualizerAPI.setNeuromodulatorParams(record.brain.profile)
const bytes = record.brain.tensor.volume ? decodeBase64(record.brain.tensor.volume.data)
                                         : buildSeedVolume(record.brain.tensor.seed, record.brain.regions)
const field = Float32Array.from(bytes, (b) => b / 255)   // dim³ activity, §1 order
```

## In the_jokesters

**Storage** (`PersonalityRecordStore` over `MemoryManager.personalityBackend()`):
profile-namespaced localStorage key `personality-<id>` plus an index, and — when HF cloud
credentials are set — the sync queue writes `profile/personalities/<id>.json` to the user's
dataset. Loads try local first, then the cloud copy. Everything read back is validated, so a
foreign or corrupt file never reaches a prompt. Only aggregate style is stored — no raw chat lines.

**User impersonation mode** (`user_impersonation`, `src/Director/modes/ImpersonationMode.ts`):
the user chats; after two lines the Comedian answers each line *as the user*, with
`styleInstruction(record)` passed as the turn's hidden instruction; the Philosopher judges the
impression; every third round the Scientist reads out the "brain scan" (`brainSummary`). The
user's record (`user-<profile>`) is merged with each session's lines and saved every three
rounds and when the scene ends, so the next session starts already knowing them.
`scenario.config.impersonationName` sets what the cast calls the user.

**Other agents / characters:** `buildPersonalityRecord({ kind: 'agent', … })` or
`updatePersonalityRecord(previous, lines, …)` from any set of lines (e.g. one performer's turns),
and `styleInstruction(record)` gives the constraint text for whoever plays it.
