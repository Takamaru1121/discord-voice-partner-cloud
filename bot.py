import os, io, asyncio, tempfile
from dotenv import load_dotenv
import discord
from discord.ext import commands
from google import genai
from google.genai import types
from google.cloud import firestore
import edge_tts

load_dotenv()
bot = commands.Bot(command_prefix="!", intents=discord.Intents.all())
gemini_client = genai.Client(api_key=os.getenv("GEMINI_API_KEY"))
db = firestore.Client()

async def speak_auto(vc: discord.VoiceClient, text: str):
    with tempfile.NamedTemporaryFile(suffix=".mp3", delete=False) as tmp:
        path = tmp.name
    await edge_tts.Communicate(text, "ja-JP-NanamiNeural").save(path)
    while vc.is_playing():
        await asyncio.sleep(0.2)
    done = asyncio.Event()
    vc.play(discord.FFmpegPCMAudio(path), after=lambda e: (os.remove(path), bot.loop.call_soon_threadsafe(done.set)))
    await done.wait()

@bot.command()
async def join(ctx):
    if not ctx.author.voice:
        return await ctx.send("先にボイスチャンネルへ入ってください。")
    vc = await ctx.author.voice.channel.connect()
    await asyncio.sleep(2.5)
    await speak_auto(vc, f"{ctx.author.display_name}さん、接続完了です。いつでも話しかけてください。")

@bot.event
async def on_message(msg):
    if msg.author.bot:
        return
    if msg.content.startswith("!"):
        return await bot.process_commands(msg)
    vc = msg.guild.voice_client if msg.guild else None
    if not vc:
        return
    uid, uname = str(msg.author.id), msg.author.display_name
    doc = db.collection("discord_users").document(uid).get()
    hist = doc.to_dict().get("history", []) if doc.exists else []
    prompt = f"話者:{uname}。履歴:{hist[-5:]}。2文以内で自然に返答して。"
    audio = next((a for a in msg.attachments if a.content_type and "audio" in a.content_type), None)
    contents = [types.Part.from_bytes(data=await audio.read(), mime_type=audio.content_type), prompt] if audio else [f"{prompt}\n発言:{msg.content}"]
    res = await asyncio.to_thread(gemini_client.models.generate_content, model="gemini-3.5-flash-lite", contents=contents)
    reply = res.text.strip()
    await msg.reply(reply, mention_author=False)
    hist.append({"u": msg.content or "(音声)", "a": reply})
    db.collection("discord_users").document(uid).set({"name": uname, "history": hist[-10:]}, merge=True)
    await speak_auto(vc, reply)

bot.run(os.getenv("DISCORD_BOT_TOKEN"))
