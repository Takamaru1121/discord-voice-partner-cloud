import fs from 'fs';
import 'dotenv/config';
import { spawn } from 'child_process';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const ffmpegPath = require('ffmpeg-static');

import { Client, Events, GatewayIntentBits } from 'discord.js';
import {
  joinVoiceChannel,
  createAudioPlayer,
  createAudioResource,
  EndBehaviorType,
  VoiceConnectionStatus,
  entersState,
  AudioPlayerStatus,
  StreamType,
  NoSubscriberBehavior,
  getVoiceConnection,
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

function pcmToWav(pcm) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(2, 22);
  header.writeUInt32LE(48000, 24);
  header.writeUInt32LE(192000, 28);
  header.writeUInt16LE(4, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

async function speakText(player, text) {
  try {
    const urls = googleTTS.getAllAudioUrls(text, { lang: 'ja', slow: false });
    const bufs = [];
    for (const u of urls) {
      const r = await fetch(u.url);
      bufs.push(Buffer.from(await r.arrayBuffer()));
    }
    const mp3 = Buffer.concat(bufs);
    console.log(`[TTS] 音声データ取得完了 (${mp3.length} bytes)`);

    const ff = spawn(ffmpegPath, ['-i', 'pipe:0', '-filter:a', 'atempo=2.0', '-f', 's16le', '-ar', '48000', '-ac', '2', 'pipe:1'], {
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    ff.stdin.end(mp3);

    const res = createAudioResource(ff.stdout, { inputType: StreamType.Raw });
    player.play(res);

    await new Promise((ok) => {
      const t = setTimeout(ok, 8000);
      player.once(AudioPlayerStatus.Idle, () => {
        clearTimeout(t);
        ok();
      });
      player.once('error', (e) => {
        console.error('[PlayErr]', e.message);
        clearTimeout(t);
        ok();
      });
    });
  } catch (e) {
    console.error('[TTS Error]', e.message);
  }
}

function attachReceiver(conn, player, guild) {
  conn.receiver.speaking.on('start', (uid) => {
    if (activeSpeakers.has(uid) || isProcessing) return;
    const member = guild.members.cache.get(uid);
    if (!member || member.user.bot) return;

    activeSpeakers.add(uid);
    const uname = member.displayName;
    console.log(`[Listening] ${uname}`);

    const opus = conn.receiver.subscribe(uid, {
      end: { behavior: EndBehaviorType.AfterSilence, duration: 1200 },
    });
    const dec = new prism.opus.Decoder({ rate: 48000, channels: 2, frameSize: 960 });
    const chunks = [];
    opus.pipe(dec);
    dec.on('data', (c) => chunks.push(c));
    dec.on('error', () => {});

    opus.once('end', async () => {
      activeSpeakers.delete(uid);
      const pcm = Buffer.concat(chunks);
      if (pcm.length < 150000 || isProcessing) return;

      isProcessing = true;
      try {
        const docRef = db.collection('discord_users').doc(String(uid));
        const snap = await docRef.get();
        const hist = snap.exists ? snap.data().history || [] : [];
        const histStr = hist.map((h) => `${uname}: ${h.user}\nAI: ${h.ai}`).join('\n');

        const persona = fs.existsSync('./persona.txt') ? fs.readFileSync('./persona.txt', 'utf8').trim() : '';
        const prompt = `${persona}\n現在の話者は「${uname}」さんです。音声を聞き取り、2文以内の自然な話し言葉で簡潔に返答してください。無音や雑音のみならNO_SPEECHとだけ出力してください。\n過去の会話履歴:\n${histStr}`;
        const out = await ai.models.generateContent({
          model: 'gemini-3.5-flash-lite',
          contents: [{ inlineData: { data: pcmToWav(pcm).toString('base64'), mimeType: 'audio/wav' } }, prompt],
        });

        const reply = (out.text || '').trim();
        if (!reply || reply.includes('NO_SPEECH')) return;

        console.log(`[Reply -> ${uname}]: ${reply}`);
        hist.push({ user: '(音声)', ai: reply });
        docRef.set({ name: uname, history: hist.slice(-10) }, { merge: true }).catch(() => {});
        await speakText(player, reply);
      } catch (err) {
        console.error('[Turn Error]', err.message);
      } finally {
        isProcessing = false;
        console.log('[Ready] 次の発話を待機中...');
      }
    });
  });
}

client.once(Events.ClientReady, (c) => console.log(`Ready: ${c.user.tag}`));

client.on(Events.MessageCreate, async (msg) => {
  if (msg.author.bot) return;
  if (msg.content === "!leave") {
    const activeConn = getVoiceConnection(msg.guild.id);
    if (!activeConn) return msg.reply("現在ボイスチャンネルに参加していません。");
    if (msg.member?.voice?.channelId !== activeConn.joinConfig.channelId) {
      return msg.reply("同じ通話内のメンバーのみ切断できます。");
    }
    activeSpeakers.clear();
    isProcessing = false;
    activeConn.destroy();
    return msg.reply("👋 ボイスチャンネルから退出しました。");
  }
  if (msg.content !== "!join") return;
  const ch = msg.member?.voice?.channel;
  if (!ch) return msg.reply('先にボイスチャンネルへ参加してください。');

  const conn = joinVoiceChannel({
    channelId: ch.id,
    guildId: ch.guild.id,
    adapterCreator: ch.guild.voiceAdapterCreator,
    selfDeaf: false,
    selfMute: false,
    daveEncryption: true,
  });

  const player = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Play } });
  conn.subscribe(player);

  await entersState(conn, VoiceConnectionStatus.Ready, 20000);
  attachReceiver(conn, player, ch.guild);
  await msg.reply(`🎙 **${ch.name}** に参加しました！`);
  await speakText(player, `${msg.member.displayName}さん、こんにちは！`);
});


client.on(Events.VoiceStateUpdate, (oldState) => {
  const guild = oldState.guild;
  const activeConn = getVoiceConnection(guild.id);
  if (!activeConn) return;
  const botCh = guild.channels.cache.get(activeConn.joinConfig.channelId);
  if (botCh && botCh.members.filter((m) => !m.user.bot).size === 0) {
    activeSpeakers.clear();
    isProcessing = false;
    activeConn.destroy();
  }
});

const handleShutdown = async () => {
  for (const [, g] of client.guilds.cache) {
    const conn = getVoiceConnection(g.id);
    if (conn) conn.destroy();
  }
  await client.destroy();
  process.exit(0);
};
process.on("SIGINT", handleShutdown);
process.on("SIGTERM", handleShutdown);

client.login(process.env.DISCORD_BOT_TOKEN);




