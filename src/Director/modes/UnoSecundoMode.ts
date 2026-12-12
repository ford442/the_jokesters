import type { Scenario } from '../Director';
import type { ModeContext } from './ModeContext';
import type { ContentPart } from '../../llm/LLMEngine';
import type { Agent } from '../../types/chat';
import { chatForAgentWithComedy } from '../../comedy/comedyModeHelpers';
import {
    AppearanceSchema,
    PersonalitySchema,
    ProfileOps,
    UNO_SECUNDO_AGENT_ID,
    buildDoublePersona,
    doubleName,
    profileCompleteness,
    type UnoSecundoProfile,
} from '../../viewer/unoSecundoProfile';
import type { ViewerHub } from '../../viewer/ViewerHub';
import { PHOTO_LINE_PREFIX } from '../../viewer/ViewerSenses';

/**
 * UNO SECUNDO — the cast builds an impression of the viewer, then the impression walks on.
 *
 * Act 1 "Casting call": the three regulars interview the viewer (typed or spoken via the 🎤
 * button), look at them (📷 webcam / 🖼 upload; a vision model describes them, otherwise they
 * describe themselves) and every answer goes into the local Uno Secundo profile.
 * Act 2 "The double": a sixth speaker built from that profile performs *as the viewer*, with the
 * real viewer in the room. Typing "that's me" / "not me" rates the double's last line and the
 * rating is folded back into its persona, so the impression improves over the scene.
 *
 * Unlike `vision` (riffs on any picture) or `interview`/`therapy` (the cast plays roles at you),
 * the payoff here is hearing yourself impersonated — and the profile persists between visits
 * (local IndexedDB only; "Forget me" in the viewer bar wipes it).
 */

const HOST = 'comedian';
const USER_COLOR = '#ffffff';
const BANNER_COLOR = '#c56cf0';

export interface InterviewQuestion {
    agent: 'comedian' | 'philosopher' | 'scientist';
    /** What the agent should ask (its own words); the answer is filed under `topic`. */
    ask: string;
    topic: string;
}

export const INTERVIEW_QUESTIONS: readonly InterviewQuestion[] = [
    { agent: 'comedian', topic: 'what they do all day', ask: 'Ask the audience member what they actually do all day — job, school, chaos, whatever.' },
    { agent: 'philosopher', topic: 'what they care about', ask: 'Ask the audience member one deep question: what do they care about more than they admit?' },
    { agent: 'scientist', topic: 'a pet peeve', ask: 'Ask the audience member for their most specific, petty pet peeve, as if collecting lab data.' },
    { agent: 'comedian', topic: 'their go-to story', ask: 'Ask the audience member for the story they always tell at parties.' },
    { agent: 'philosopher', topic: 'how friends describe them', ask: 'Ask the audience member how their friends would describe them in three words.' },
    { agent: 'scientist', topic: 'a weird habit', ask: 'Ask the audience member about one weird habit or routine they have.' },
];

/** Beats the double performs in act 2, rotated. `{{name}}` is the viewer's name. */
export const DOUBLE_BEATS: readonly string[] = [
    '(As {{name}}, tell the cast what you have been up to today, in your own voice.)',
    '(As {{name}}, react to the last thing said exactly the way you would.)',
    '(As {{name}}, complain about your pet peeve like it just happened.)',
    '(As {{name}}, tell your go-to story — badly, the way you always do.)',
    '(As {{name}}, defend yourself: someone claims the real {{name}} is cooler than you.)',
];

export type Rating = 1 | -1 | null;

/** "that's me" / "+1" / "so me" → 1; "not me" / "-1" / "nope" → -1; otherwise null. */
export function parseRating(input: string): Rating {
    const t = input.trim().toLowerCase();
    if (/^(\+1|👍|yes+|that'?s (so )?me|so me|spot on|nailed it)[.!]*$/.test(t)) return 1;
    if (/^(-1|👎|nope|no+|not me|that'?s not me|wrong)[.!]*$/.test(t)) return -1;
    return null;
}

/** How many interview questions to ask: full set for a new viewer, a catch-up for a returning one. */
export function interviewLength(p: UnoSecundoProfile): number {
    const c = profileCompleteness(p);
    if (c >= 70) return 1;
    if (c >= 40) return 3;
    return INTERVIEW_QUESTIONS.length;
}

export function buildDoubleAgent(p: UnoSecundoProfile): Agent {
    return {
        id: UNO_SECUNDO_AGENT_ID,
        name: doubleName(p),
        systemPrompt: `${buildDoublePersona(p)}\nEnd your response with "###".`,
        temperature: 0.95,
        top_p: 0.95,
        color: BANNER_COLOR,
    };
}

function say(ctx: ModeContext, agent: string, prompt: string): Promise<string | null> {
    return chatForAgentWithComedy(ctx, agent, prompt, async (s) => await ctx.callbacks.onSpeak(s, agent, {}));
}

/**
 * Next viewer line. Snapshot lines (`📷 …`) answer a photo prompt when `acceptPhoto`; otherwise
 * they are skipped (the image is already in the hub) so a snap never becomes an interview answer.
 */
async function ask(ctx: ModeContext, acceptPhoto = false): Promise<string> {
    while (ctx.isRunning()) {
        const line = (await ctx.waitForInput()).trim();
        if (line.startsWith(PHOTO_LINE_PREFIX)) {
            if (acceptPhoto) return '';
            continue;
        }
        if (line) ctx.callbacks.onMessage('You', line, USER_COLOR);
        return line;
    }
    return '';
}

/** Vision model: structured appearance from the latest photo. Text-only models: null. */
async function describePhoto(ctx: ModeContext, viewer: ViewerHub): Promise<boolean> {
    const img = viewer.latestImage();
    if (!img || !ctx.manager.supportsImageInput()) return false;
    const content: ContentPart[] = [
        { type: 'text', text: 'Describe the person in this photo for a friendly celebrity-impression sketch. Only visible, non-sensitive details (no guesses about age, health, ethnicity). JSON: {"hair","face","clothing","vibe","details":[...]}' },
        { type: 'image_url', image_url: { url: img.dataUrl } },
    ];
    try {
        const r = await ctx.manager.completeStructured([{ role: 'user', content }], AppearanceSchema, { temperature: 0.4, max_tokens: 200, stream: false });
        if (!r.ok) return false;
        await viewer.update((p) => ProfileOps.setAppearance(p, r.data));
        return true;
    } catch (e) {
        console.warn('[UnoSecundo] photo description failed:', e);
        return false;
    }
}

async function synthesizePersonality(ctx: ModeContext, viewer: ViewerHub): Promise<void> {
    const p = viewer.getProfile();
    if (p.quotes.length < 2) return;
    const evidence = [...p.facts.slice(-12), ...p.quotes.slice(-12).map((q) => `said: "${q}"`)].join('\n');
    try {
        const r = await ctx.manager.completeStructured(
            [
                { role: 'system', content: 'You profile a person for an affectionate comedy impression. Use only the evidence. No diagnoses or sensitive guesses.' },
                { role: 'user', content: `EVIDENCE:\n${evidence}\n\nJSON: {"traits":[3-6 adjectives],"humor":"...","obsessions":[...],"summary":"..."}` },
            ],
            PersonalitySchema,
            { temperature: 0.5, max_tokens: 220, stream: false },
        );
        if (r.ok) await viewer.update((prev) => ProfileOps.setPersonality(prev, r.data));
    } catch (e) {
        console.warn('[UnoSecundo] personality synthesis failed:', e);
    }
}

async function castingCall(ctx: ModeContext, viewer: ViewerHub): Promise<void> {
    let p = viewer.getProfile();

    if (!p.name) {
        await say(ctx, HOST, '(You are hosting "Uno Secundo": tonight the cast builds a live impression of the audience member watching. Welcome them warmly and ask their name.)');
        const name = await ask(ctx);
        if (!ctx.isRunning()) return;
        if (name) await viewer.update((prev) => ProfileOps.addQuote(ProfileOps.setName(prev, name.replace(/^(i'?m|my name is|it'?s)\s+/i, '').split(/[,.!]/)[0]), name));
        p = viewer.getProfile();
    } else {
        await say(ctx, HOST, `(You are hosting "Uno Secundo". ${p.name} is back! Welcome them back and tell them the cast is going to brush up their impression.)`);
    }

    // Look at them.
    if (!viewer.latestImage()) {
        ctx.callbacks.onMessage('Director', '📷 Turn on the camera and snap, or 🖼 upload a photo — or just type to skip.', BANNER_COLOR);
        await say(ctx, 'scientist', '(Ask the audience member to show their face — camera snapshot or a photo — for "visual calibration". Or they can describe themselves.)');
        const reply = await ask(ctx, true);
        if (!ctx.isRunning()) return;
        if (reply && !viewer.latestImage()) await viewer.update((prev) => ProfileOps.setAppearance(ProfileOps.addQuote(prev, reply), { vibe: reply.slice(0, 120) }));
    }
    const img = viewer.latestImage();
    if (img) {
        await viewer.update((prev) => (prev.photos.some((ph) => ph.dataUrl === img.dataUrl) ? prev : ProfileOps.addPhoto(prev, img.dataUrl, img.source)));
        const saw = await describePhoto(ctx, viewer);
        const a = viewer.getProfile().appearance;
        if (saw) {
            await say(ctx, HOST, `(You can see the audience member now: ${JSON.stringify(a)}. Riff kindly on one detail.)`);
        } else {
            await say(ctx, HOST, '(You got their photo but your eyes are "still loading" (this model cannot see images). Ask them to describe their look in one line.)');
            const desc = await ask(ctx);
            if (!ctx.isRunning()) return;
            if (desc) await viewer.update((prev) => ProfileOps.setAppearance(prev, { vibe: desc.slice(0, 120) }));
        }
    }

    if (!viewer.getProfile().voice.style) {
        ctx.callbacks.onMessage('Director', '🎙️ Optional: press "Voice sample" and talk for 5 s so your double gets the closest voice.', BANNER_COLOR);
    }

    // Interview.
    const n = interviewLength(viewer.getProfile());
    const start = Math.floor(Math.random() * INTERVIEW_QUESTIONS.length);
    for (let i = 0; i < n && ctx.isRunning(); i++) {
        const q = INTERVIEW_QUESTIONS[(start + i) % INTERVIEW_QUESTIONS.length];
        await say(ctx, q.agent, `(UNO SECUNDO casting interview. ${q.ask} One short question, in character.)`);
        const answer = await ask(ctx);
        if (!ctx.isRunning()) return;
        if (!answer) continue;
        await viewer.update((prev) => ProfileOps.addFact(ProfileOps.addQuote(prev, answer), `${q.topic}: ${answer.slice(0, 160)}`));
    }
}

export async function runUnoSecundoLoop(_scenario: Scenario, ctx: ModeContext): Promise<void> {
    const viewer = ctx.callbacks.viewer;
    ctx.callbacks.onMessage('Director', '🪞 UNO SECUNDO: the cast is building your double', BANNER_COLOR);
    if (!viewer) {
        ctx.callbacks.onError('Uno Secundo needs the viewer bar (camera / mic) — not available in this build.');
        ctx.stopScene();
        return;
    }
    await viewer.whenReady();

    let entered = false;
    try {
        await castingCall(ctx, viewer);
        if (!ctx.isRunning()) return;

        ctx.callbacks.onMessage('Director', '🧠 Compiling your personality…', '#888');
        await synthesizePersonality(ctx, viewer);
        if (!ctx.isRunning()) return;

        // Act 2: the double walks on.
        let profile = viewer.getProfile();
        let double = buildDoubleAgent(profile);
        ctx.manager.setGuestAgent(double);
        ctx.callbacks.onGuestEnter?.({ id: double.id, name: double.name, color: double.color, voiceStyle: profile.voice.style ?? 'F1' });
        entered = true;
        ctx.callbacks.onShowCue?.('act_break');
        ctx.callbacks.onMessage('Director', `🚪 ${double.name} walks on. Talk to yourself! Type "that's me" or "not me" to rate the impression.`, BANNER_COLOR);

        await say(ctx, HOST, `(Introduce "${double.name}", a perfect copy of the audience member, built from everything they just told you. Big showbiz intro.)`);
        let lastDoubleLine = (await say(ctx, double.id, `(Walk on stage as ${profile.name || 'the audience member'}. Say hi to the cast and to "the other you" watching.)`)) ?? '';

        let round = 0;
        while (ctx.isRunning()) {
            const input = await ask(ctx);
            if (!ctx.isRunning()) break;

            const rating = parseRating(input);
            if (rating !== null && lastDoubleLine) {
                await viewer.update((p) => ProfileOps.rate(p, lastDoubleLine, rating));
                await say(ctx, HOST, rating > 0
                    ? `(The real audience member says the double nailed it. Gloat on the double's behalf.)`
                    : `(The real audience member says "that's not me!" Tease the double and tell it to recalibrate.)`);
            } else if (input) {
                await viewer.update((p) => ProfileOps.addQuote(p, input));
                lastDoubleLine = (await say(ctx, double.id, `(The real you just said: "${input}". Respond to yourself — agree too hard, or argue with yourself.)`)) ?? lastDoubleLine;
            }

            // Refresh the persona every few rounds so new quotes and ratings land.
            if (++round % 3 === 0) {
                profile = viewer.getProfile();
                double = buildDoubleAgent(profile);
                ctx.manager.setGuestAgent(double);
            }

            if (!ctx.isRunning()) break;
            const reactor = (['philosopher', 'scientist', 'comedian'] as const)[round % 3];
            await say(ctx, reactor, `(React to ${double.name} as if comparing them to the real audience member. One line, then toss them a prompt.)`);
            const beat = DOUBLE_BEATS[round % DOUBLE_BEATS.length].replace(/\{\{name\}\}/g, profile.name || 'the audience member');
            lastDoubleLine = (await say(ctx, double.id, beat)) ?? lastDoubleLine;
        }
    } finally {
        if (entered) {
            ctx.manager.setGuestAgent(null);
            ctx.callbacks.onGuestExit?.(UNO_SECUNDO_AGENT_ID);
        }
    }
}
