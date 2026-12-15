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
const MODELS = [process.env.CLOUD_MODEL || 'gemini-3.5-flash-lite'];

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
      ['-i', 'pipe:0', '-filter:a', 'atempo=1.6', '-f', 's16le', '-ar', '48000', '-ac', '2', 'pipe:1'],
      { stdio: ['pipe', 'pipe', 'ignore'] }
    );
    ff.stdin.end(mp3);

    const res = createAudioResource(ff.stdout, { inputType: StreamType.Raw });
    player.play(res);

    await new Promise((ok) => {
      const t = setTimeout(ok, Math.max(8000, text.length * 350 + 5000));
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
    if (member?.user?.bot) return;

    activeSpeakers.add(uid);
    const uname = member?.displayName || "ユーザー";

    const opus = conn.receiver.subscribe(uid, {
      end: { behavior: EndBehaviorType.AfterSilence, duration: 800 },
    });
    const dec = new prism.opus.Decoder({ rate: 48000, channels: 2, frameSize: 960 });
    const chunks = [];
    opus.on('error', () => { activeSpeakers.delete(uid); });
    opus.pipe(dec);
    dec.on('data', (c) => chunks.push(c));
    dec.on('error', () => { activeSpeakers.delete(uid); });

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

        const hist = await getCachedHistory(uid);
        const histStr = hist.slice(-4).map((h) => `${uname}: ${h.user}\nAI: ${h.ai}`).join('\n');
        const persona = loadPersona();

        const unifiedPrompt = `【現在の話者】${uname}
【${uname}との直近の会話履歴】
${histStr}

添付の音声データを聞き取り、以下のJSON形式のみを出力してください。
環境音・無音・ノイズのみで人間の日本語発話が聞き取れない場合は {"heard": "NONE", "reply": ""} を返してください。
聞き取れた場合は、直前の返答と同じフレーズを繰り返さず、話題に噛み合う2文以内の自然な返答を作成してください。
出力フォーマット: {"heard": "聞き取った発話テキスト", "reply": "AIの返答テキスト"}`;

        const res = await generateWithFallback(
          [
            { inlineData: { data: cleanWav.toString('base64'), mimeType: 'audio/wav' } },
            unifiedPrompt,
          ],
          {
            systemInstruction: persona,
            responseMimeType: 'application/json',
            maxOutputTokens: 220,
            temperature: 0.7,
          }
        );

        const parsed = JSON.parse((res.text || '{}').trim());
        const heard = (parsed.heard || '').trim();
        const reply = (parsed.reply || '').trim();
        if (!heard || heard === 'NONE' || !reply) return;

        console.log(`[${((Date.now() - t0) / 1000).toFixed(2)}s] ${uname}「${heard}」 -> ${reply}`);
        hist.push({ user: heard, ai: reply });
        if (hist.length > 10) hist.splice(0, hist.length - 10);
        memoryCache.set(uid, hist);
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
  if (msg.author.bot) return;
  const cmd = msg.content.trim();

  if (cmd === '!leave') {
    const conn = getVoiceConnection(msg.guild.id);
    if (conn) conn.removeAllListeners(); conn.destroy();
    if (msg.guild.members.me?.voice?.channel) {
      await msg.guild.members.me.voice.disconnect();
      await msg.reply('👋 ボイスチャンネルから退出したわ。また用ができたら呼びなさい。');
    } else {
      await msg.reply('今はボイスチャンネルに入っていないわよ。');
    }
    return;
  }

  if (cmd !== '!join') return;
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
    console.warn('[Join Warn]', err.message);
  }
});

client.on(Events.VoiceStateUpdate, (oldState, newState) => {
  const guild = oldState.guild || newState.guild;
  const conn = getVoiceConnection(guild.id);
  if (!conn) return;

  const targetCh = oldState.channel || guild.members.me?.voice?.channel;
  if (!targetCh) return;
  if (conn.joinConfig.channelId !== targetCh.id) return;

  const humans = targetCh.members.filter((m) => !m.user.bot && m.id !== oldState.id);
  if (humans.size === 0) {
    conn.removeAllListeners(); conn.destroy();
    console.log(`[AutoLeave] ${targetCh.name} が無人になったため退出しました`);
  }
});

async function gracefulShutdown(signal) {
  console.log(`[Shutdown] ${signal} を受信しました。接続をクリーンアップします...`);
  for (const guild of client.guilds.cache.values()) {
    const conn = getVoiceConnection(guild.id);
    if (conn) conn.removeAllListeners(); conn.destroy();
  }
  await client.destroy();
  process.exit(0);
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

client.login(process.env.DISCORD_BOT_TOKEN);
