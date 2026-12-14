import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { spawn } from 'child_process';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const ffmpegPath = require('ffmpeg-static');
const __dirname = path.dirname(fileURLToPath(import.meta.url));

import { Client, Events, GatewayIntentBits } from 'discord.js';
import {
  joinVoiceChannel,
  getVoiceConnection,
  createAudioPlayer,
  createAudioResource,
  EndBehaviorType,
  VoiceConnectionStatus,
  entersState,
  AudioPlayerStatus,
  StreamType,
  NoSubscriberBehavior,
} from '@discordjs/voice';
import prism from 'prism-media';
import { GoogleGenAI } from '@google/genai';
import { Firestore } from '@google-cloud/firestore';
import * as googleTTS from 'google-tts-api';

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
const db = new Firestore();
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.GuildMembers,
  ],
});

let isProcessing = false;
const activeSpeakers = new Set();
const memoryCache = new Map();
const MODELS = ['gemini-3.5-flash-lite', 'gemini-3.6-flash'];

function loadPersona() {
  const p = path.join(__dirname, 'persona.txt');
  if (!fs.existsSync(p)) return '';
  return fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '').trim();
}

function convertPcmToCleanWav(pcm48kStereo) {
  return new Promise((resolve, reject) => {
    const ff = spawn(
      ffmpegPath,
      ['-f', 's16le', '-ar', '48000', '-ac', '2', '-i', 'pipe:0', '-ar', '16000', '-ac', '1', '-f', 'wav', 'pipe:1'],
      { stdio: ['pipe', 'pipe', 'ignore'] }
    );
    const out = [];
    ff.stdout.on('data', (d) => out.push(d));
    ff.stdout.on('end', () => resolve(Buffer.concat(out)));
    ff.on('error', reject);
    ff.stdin.end(pcm48kStereo);
  });
}

async function getCachedHistory(uid) {
  if (memoryCache.has(uid)) return memoryCache.get(uid);
  const snap = await db.collection('discord_users').doc(String(uid)).get();
  const hist = snap.exists ? snap.data().history || [] : [];
  memoryCache.set(uid, hist);
  return hist;
}

async function generateWithFallback(contents, config) {
  let lastErr;
  for (const model of MODELS) {
    try {
      return await ai.models.generateContent({ model, contents, config });
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr;
}

async function speakText(player, text) {
  try {
    const urls = googleTTS.getAllAudioUrls(text, { lang: 'ja', slow: false });
    const bufs = await Promise.all(
      urls.map(async (u) => Buffer.from(await (await fetch(u.url)).arrayBuffer()))
    );
    const mp3 = Buffer.concat(bufs);

    const ff = spawn(
      ffmpegPath,
      [
        '-i', 'pipe:0',
        '-filter:a', 'atempo=1.6',
        '-f', 's16le',
        '-ar', '48000',
        '-ac', '2',
        'pipe:1',
      ],
      { stdio: ['pipe', 'pipe', 'ignore'] }
    );
    ff.stdin.end(mp3);

    const res = createAudioResource(ff.stdout, { inputType: StreamType.Raw });
    player.play(res);

    await new Promise((ok) => {
      const t = setTimeout(ok, 8000);
      player.once(AudioPlayerStatus.Idle, () => {
        clearTimeout(t);
        ok();
      });
      player.once('error', () => {
        clearTimeout(t);
        ok();
      });
    });
  } catch (e) {
    console.error('[TTS Error]', e.message);
  }
}

function attachReceiver(conn, player, guild) {
  conn.receiver.speaking.removeAllListeners('start');

  conn.receiver.speaking.on('start', (uid) => {
    if (activeSpeakers.has(uid) || isProcessing) return;
    const member = guild.members.cache.get(uid);
    if (!member || member.user.bot) return;

    activeSpeakers.add(uid);
    const uname = member.displayName;

    const opus = conn.receiver.subscribe(uid, {
      end: { behavior: EndBehaviorType.AfterSilence, duration: 800 },
    });
    const dec = new prism.opus.Decoder({ rate: 48000, channels: 2, frameSize: 960 });
    const chunks = [];
    opus.pipe(dec);
    dec.on('data', (c) => chunks.push(c));
    dec.on('error', () => {});

    opus.once('end', async () => {
      opus.unpipe(dec);
      dec.destroy();
      activeSpeakers.delete(uid);

      const pcm = Buffer.concat(chunks);
      chunks.length = 0;
      if (pcm.length < 110000 || isProcessing) return;

      let peak = 0;
      for (let i = 0; i < pcm.length; i += 2) {
        const v = Math.abs(pcm.readInt16LE(i));
        if (v > peak) peak = v;
      }
      if (peak < 500) return;

      isProcessing = true;
      const t0 = Date.now();
      try {
        const cleanWav = await convertPcmToCleanWav(pcm);

        // 【Stage 1】名前・性格を渡さない純粋な音声認識（STT専用）
        const sttRes = await generateWithFallback(
          [
            { inlineData: { data: cleanWav.toString('base64'), mimeType: 'audio/wav' } },
            'この音声に含まれている日本語の発話だけを正確に文字起こししてください。環境音・呼吸音・無音のみで言葉が聞き取れない場合は「NONE」とだけ出力してください。',
          ],
          {
            maxOutputTokens: 100,
            temperature: 0.1,
            thinkingConfig: { thinkingLevel: 'LOW' },
          }
        );

        const heard = (sttRes.text || '').trim();
        if (!heard || heard === 'NONE' || heard.includes('NONE')) return;

        // 【Stage 2】話者識別＆Firestore記憶＆外部ペルソナによる返答生成
        const hist = await getCachedHistory(uid);
        const histStr = hist.slice(-4).map((h) => `${uname}: ${h.user}\nAI: ${h.ai}`).join('\n');
        const persona = loadPersona();

        const chatPrompt = `【現在の話者】${uname}
【${uname}との直近の会話履歴】
${histStr}

【${uname}の今回の発言】
${heard}

上記の「${uname}の今回の発言」に対して、直前の返答と同じフレーズを繰り返さず、話題に噛み合う2文以内の自然な返答をしてください。`;

        const chatRes = await generateWithFallback([chatPrompt], {
          systemInstruction: persona,
          maxOutputTokens: 150,
          temperature: 0.8,
          thinkingConfig: { thinkingLevel: 'LOW' },
        });

        const reply = (chatRes.text || '').trim();
        if (!reply) return;

        console.log(`[${((Date.now() - t0) / 1000).toFixed(2)}s] ${uname}「${heard}」 -> ${reply}`);
        hist.push({ user: heard, ai: reply });
        memoryCache.set(uid, hist.slice(-10));
        db.collection('discord_users').doc(String(uid)).set({ name: uname, history: hist.slice(-10) }, { merge: true }).catch(() => {});

        await speakText(player, reply);
      } catch (err) {
        console.error('[Turn Error]', err.message);
      } finally {
        isProcessing = false;
      }
    });
  });
}

client.once(Events.ClientReady, (c) => {
  console.log(`Ready: ${c.user.tag} | Persona: ${loadPersona().slice(0, 35)}...`);
});

client.on(Events.MessageCreate, async (msg) => {
  if (msg.author.bot || msg.content !== '!join') return;
  const ch = msg.member?.voice?.channel;
  if (!ch) return msg.reply('先にボイスチャンネルへ参加してください。');

  try {
    const oldConn = getVoiceConnection(ch.guild.id);
    if (oldConn) oldConn.destroy();

    const conn = joinVoiceChannel({
      channelId: ch.id,
      guildId: ch.guild.id,
      adapterCreator: ch.guild.voiceAdapterCreator,
      selfDeaf: false,
      selfMute: false,
      daveEncryption: true,
    });

    conn.on('error', (err) => console.error('[Voice Error]', err.message));

    const player = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Play } });
    conn.subscribe(player);

    await entersState(conn, VoiceConnectionStatus.Ready, 45000);
    attachReceiver(conn, player, ch.guild);
    await msg.reply(`🎙 **${ch.name}** に接続しました！`);
    await speakText(player, `おや、${msg.member.displayName}。準備はできているわよ、さっさと話しなさい。`);
  } catch (err) {
    console.error('[Join Retryable Error]', err.message);
    await msg.reply(`⚠️ 接続がタイムアウトしました（もう一度 \`!join\` を送ってください）: ${err.message}`);
  }
});

client.login(process.env.DISCORD_BOT_TOKEN);

