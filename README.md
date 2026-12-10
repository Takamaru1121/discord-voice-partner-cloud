# Discord Voice Partner Cloud

Discordボイスチャンネル上でメンバーごとの会話記憶を保持しながら音声対話を行う、クラウドネイティブ構成のAI Bot基盤です。
推論処理を Google Gemini API へ集約し、Google Cloud Always Free枠（Compute Engine `e2-micro`）での24時間稼働とコストゼロ運用を目指して設計しました。

## システムアーキテクチャ

```mermaid
flowchart LR
    User(["Discord ユーザー"]) --> Discord["Discord Gateway / Voice"]
    subgraph GCP ["Google Cloud (Terraform管理)"]
        subgraph Docker ["Docker コンテナ (Python 3.11)"]
            Bot["discord.py Bot"] --> Mem["メンバー別記憶管理"]
            Bot --> PyAV["PyAV (48kHz PCM変換)"]
        end
    end
    Discord <--> Bot
    Bot <--> Gemini["Google Gemini API"]
    Bot --> TTS["edge-tts (音声合成)"]
    Mem <--> FS[("Cloud Firestore")]
```

## 設計ポイント

1. **コスト最適化（FinOps）**：クラウド上に高価なGPUインスタンスを持たず、軽量コンテナとマネージドAPI（Gemini API / edge-tts）を組み合わせてコストゼロ運用を実現。
2. **マルチテナント記憶分離**：DiscordのユーザーIDをキーに Firestore のドキュメントを分離し、複数人の会話履歴が混在しない設計。
3. **インメモリ音声変換と自動復旧**：PyAV でメモリ上にて48kHzステレオPCMへ変換しディスクI/Oを排除。`restart: unless-stopped` による自動再起動も実装。
4. **Terraform（IaC）と最小権限IAM**：`e2-micro` VMのDocker自動構築と、Firestore読み書きのみを許可するサービスアカウント（`roles/datastore.user`）をコード化。
