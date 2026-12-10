import os
import io
import asyncio
import tempfile
import traceback
import av
from dotenv import load_dotenv

import discord
from discord.ext import commands
from google import genai
from google.genai import types
from google.cloud import firestore
import edge_tts

load_dotenv()

DISCORD_TOKEN = os.getenv("DISCORD_BOT_TOKEN")
GEMINI_API_KEY = os.getenv("GEMINI_API_KEY")

if not discord.opus.is_loaded():
    for lib in ["libopus.so.0", "libopus.so"]:
        try:
            discord.opus.load_opus(lib)
            break
        except Exception:
            pass

gemini_client = genai.Client(api_key=GEMINI_API_KEY)
db = firestore.Client()

intents = discord.Intents.default()
intents.message_content = True
intents.voice_states = True
intents.members = True

bot = commands.Bot(command_prefix="!", intents=intents)

def get_user_memory(user_id: str, user_name: str) -> dict:
    doc_ref = db.collection("discord_users").document(str(user_id))
    doc = doc_ref.get()
    if doc.exists:
        return doc.to_dict()
    data = {"name": user_name, "history": []}
    doc_ref.set(data)
    return data

def save_user_memory(user_id: str, user_name: str, user_text: str, ai_reply: str):
    doc_ref = db.collection("discord_users").document(str(user_id))
    data = get_user_memory(user_id, user_name)
    history = data.get("history", [])
    history.append({"user": user_text, "ai": ai_reply})
    history = history[-10:]
    doc_ref.set({"name": user_name, "history": history}, merge=True)

def decode_mp3_to_48k_stereo_pcm(mp3_bytes: bytes) -> bytes:
    """外部ffmpegプロセスを使わずPyAVで直接48kHz/16bit/ステレオPCMへ変換"""
    container = av.open(io.BytesIO(mp3_bytes))
    resampler = av.AudioResampler(format="s16", layout="stereo", rate=48000)
    pcm_chunks = []
    for frame in container.decode(audio=0):
        for resampled_frame in resampler.resample(frame):
            pcm_chunks.append(bytes(resampled_frame.planes[0]))
    for resampled_frame in resampler.resample(None):
        pcm_chunks.append(bytes(resampled_frame.planes[0]))
    return b"".join(pcm_chunks)

async def speak_in_vc(vc: discord.VoiceClient, text: str):
    try:
        communicate = edge_tts.Communicate(text, "ja-JP-NanamiNeural")
        mp3_io = io.BytesIO()
        async for chunk in communicate.stream():
            if chunk["type"] == "audio":
                mp3_io.write(chunk["data"])

        pcm_bytes = await asyncio.to_thread(decode_mp3_to_48k_stereo_pcm, mp3_io.getvalue())
        print(f"[TTS] PCM生成完了 ({len(pcm_bytes)} bytes)")

        while vc.is_playing():
            await asyncio.sleep(0.2)

        play_done = asyncio.Event()

        def after_play(err):
            if err:
                print(f"[Play Error] {err}")
            else:
                print("[Audio] 再生完了")
            bot.loop.call_soon_threadsafe(play_done.set)

        await asyncio.sleep(1.0)
        vc.play(discord.PCMAudio(io.BytesIO(pcm_bytes)), after=after_play)
        await play_done.wait()
    except Exception as e:
        print(f"[Speak Error] {e}")
        traceback.print_exc()

@bot.event
async def on_ready():
    print(f"Logged in as {bot.user} (ID: {bot.user.id})")

@bot.command()
async def join(ctx):
    if not ctx.author.voice:
        await ctx.send("先にボイスチャンネルへ参加してください！")
        return
    channel = ctx.author.voice.channel
    if ctx.voice_client:
        await ctx.voice_client.move_to(channel)
    else:
        await channel.connect()
    await ctx.send(f"🎙 **{channel.name}** に参加しました！チャットに話しかけるか、音声ファイル（ボイスメッセージ）を送ると声でお返事します。")
    await speak_in_vc(ctx.voice_client, f"{ctx.author.display_name}さん、こんにちは！準備完了です。")

@bot.command()
async def leave(ctx):
    if ctx.voice_client:
        await ctx.voice_client.disconnect()
        await ctx.send("👋 ボイスチャンネルから退出しました。")

@bot.event
async def on_message(message: discord.Message):
    if message.author.bot:
        return

    if message.content.startswith("!"):
        await bot.process_commands(message)
        return

    vc = message.guild.voice_client if message.guild else None
    if not vc and bot.user not in message.mentions:
        return

    user_id = str(message.author.id)
    user_name = message.author.display_name
    mem = await asyncio.to_thread(get_user_memory, user_id, user_name)
    history_text = "\n".join(
        [f"{user_name}: {h['user']}\nAI: {h['ai']}" for h in mem.get("history", [])]
    )

    audio_attachment = next(
        (a for a in message.attachments if a.content_type and "audio" in a.content_type),
        None,
    )

    prompt = f"""あなたはDiscordに参加している親切なAIパートナーです。
現在の話者は「{user_name}」さんです。2〜3文以内の自然な話し言葉で簡潔に返答してください。
【{user_name}さんとの過去の会話記憶】
{history_text}
"""

    async with message.channel.typing():
        if audio_attachment:
            audio_bytes = await audio_attachment.read()
            contents = [
                types.Part.from_bytes(data=audio_bytes, mime_type=audio_attachment.content_type),
                prompt,
            ]
            user_log = "(ボイスメッセージ)"
        else:
            if not message.content.strip():
                return
            contents = [f"{prompt}\n\n{user_name}の発言: {message.content}"]
            user_log = message.content

        response = await asyncio.to_thread(
            gemini_client.models.generate_content,
            model="gemini-3.5-flash-lite",
            contents=contents,
        )
        reply_text = response.text.strip()

    await message.reply(reply_text, mention_author=False)
    asyncio.create_task(
        asyncio.to_thread(save_user_memory, user_id, user_name, user_log, reply_text)
    )

    if vc and vc.is_connected():
        await speak_in_vc(vc, reply_text)

bot.run(DISCORD_TOKEN)
