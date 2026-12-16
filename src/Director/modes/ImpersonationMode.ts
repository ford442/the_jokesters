import type { Scenario } from '../Director';
import type { ModeContext } from './ModeContext';
import { chatForAgentWithComedy } from '../../comedy/comedyModeHelpers';
import {
    brainSummary,
    styleInstruction,
    updatePersonalityRecord,
    type PersonalityRecord,
} from '../../personality/personalityRecord';
import { PersonalityRecordStore, userPersonalityId } from '../../personality/personalityRecordStore';

/**
 * User impersonation: the user chats, the show learns *how* they talk (sentence length,
 * punctuation, fillers, catchphrases — src/personality/styleFeatures.ts) and the Comedian answers
 * every line *as the user*, with those mannerisms as a hidden style instruction. The Philosopher
 * judges the impression; the Scientist reads out the user's "brain scan" (the personality
 * record's 32³ tensor descriptor). The style is saved as the user's personality record, so the
 * next session starts already knowing them.
 *
 * Hand-written loop rather than a SceneScript: the style instruction is recomputed every round
 * and passed as `hiddenInstruction`, and the record is saved on a cadence.
 */

const MIMIC = 'comedian';
const JUDGE = 'philosopher';
const ANALYST = 'scientist';
const SAVE_EVERY_ROUNDS = 3;
const SCAN_EVERY_ROUNDS = 3;

export async function runUserImpersonationLoop(scenario: Scenario, ctx: ModeContext) {
    const userName = (scenario.config?.impersonationName || 'You').slice(0, 40);
    const target = userName === 'You' ? 'the user' : userName;
    ctx.callbacks.onMessage('Director', `🪞 IMPERSONATION MODE: the cast is learning to be ${target}`, '#8e44ad');

    const memory = ctx.memoryManager;
    const store = memory ? new PersonalityRecordStore(memory.personalityBackend()) : null;
    const id = userPersonalityId(memory?.getCurrentProfile() ?? 'default');
    // Earlier sessions' style; this session's lines are merged on top of it every round.
    const baseline: PersonalityRecord | null = store ? await store.load(id).catch(() => null) : null;
    const lines: string[] = [];
    let record = baseline;
    let dirty = false;

    const save = async () => {
        if (!store || !record || !dirty) return;
        dirty = false;
        try {
            await store.save(record);
        } catch (e) {
            console.warn('[impersonation] could not save personality record:', e);
        }
    };
    const speak = (agent: string) => async (s: string) => await ctx.callbacks.onSpeak(s, agent, {});

    const known = baseline ? styleInstruction(baseline) : null;
    await chatForAgentWithComedy(
        ctx,
        ANALYST,
        known && baseline
            ? `(LAB HOST: Welcome ${target} back. You already have their talking style on file from a previous session: brain scan ${brainSummary(baseline)}. Announce that the Comedian will now impersonate them, and invite them to say anything.)`
            : `(LAB HOST: You run an impression lab. Ask ${target} to just talk to you about anything — their day, a hot take — while you calibrate. Explain that after a couple of lines the Comedian will start answering AS them, and the Philosopher will judge how accurate it is.)`,
        speak(ANALYST),
    );

    try {
        let round = 0;
        while (ctx.isRunning()) {
            const input = await ctx.waitForInput();
            if (!ctx.isRunning()) break;
            ctx.callbacks.onMessage(`${userName === 'You' ? 'You' : `${userName} (You)`}`, input, '#ffffff');
            round++;

            lines.push(input);
            record = updatePersonalityRecord(baseline, lines, {
                id,
                kind: 'user',
                name: userName === 'You' ? 'The User' : userName,
                source: { app: 'the_jokesters', ref: 'user_impersonation' },
            });
            dirty = true;

            const style = styleInstruction(record);
            if (!style) {
                await chatForAgentWithComedy(
                    ctx,
                    ANALYST,
                    `(LAB HOST: Still calibrating. ${target} said: "${input}". Note one tiny verbal habit you noticed, like a scientist logging a specimen, and ask them to keep talking.)`,
                    speak(ANALYST),
                );
                continue;
            }

            await chatForAgentWithComedy(
                ctx,
                MIMIC,
                `(IMPRESSION: Do an impression of ${target}. They just said: "${input}". Reply to that line AS ${target} — first person, their voice, their mannerisms turned up to eleven, affectionately. Never announce that it's an impression.)`,
                speak(MIMIC),
                { chatOptions: { hiddenInstruction: style } },
            );
            if (!ctx.isRunning()) break;

            if (Math.random() > 0.35) {
                await chatForAgentWithComedy(
                    ctx,
                    JUDGE,
                    `(JUDGE: Score the Comedian's impression of ${target} out of 10, comparing it to what they really said: "${input}". Name one mannerism she nailed and one she butchered. Be petty and highbrow.)`,
                    speak(JUDGE),
                );
                if (!ctx.isRunning()) break;
            }

            if (round % SCAN_EVERY_ROUNDS === 0) {
                await chatForAgentWithComedy(
                    ctx,
                    ANALYST,
                    `(BRAIN SCAN: You have been mapping how ${target} talks onto a 32x32x32 brain tensor. Read out the result like a lab report — ${brainSummary(record)} — and explain, with fake rigor, what it says about them.)`,
                    speak(ANALYST),
                );
            }

            if (round % SAVE_EVERY_ROUNDS === 0) await save();
        }
    } finally {
        await save();
    }
}
