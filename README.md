# Discord Voice Partner Cloud

Discordボイスチャンネル上でメンバーごとの会話記憶を保持しながら音声対話を行う、クラウドネイティブ構成のAI Bot基盤です。
推論処理を Google Gemini API へ集約し、Google Cloud Always Free枠（Compute Engine `e2-micro`）での24時間稼働とコストゼロ運用を目指して設計しました。

## システムアーキテクチャ

```mermaid
flowchart LR
    User(["Discord ユーザー"]) --> Discord["Discord Gateway / Voice"]
    subgraph GCP ["Google Cloud (Terraform管理)"]
        subgraph Docker ["Docker コンテナ (Node.js 22)"]
            Bot["@discordjs/voice Bot (DAVE E2EE)"] --> Mem["メンバー別記憶管理"]
            Bot --> PyAV["ffmpeg (1.6x PCM変換)"]
        end
    end
    Discord <--> Bot
    Bot <--> Gemini["Google Gemini API"]
    Bot --> TTS["google-tts-api (音声合成)"]
    Mem <--> FS[("Cloud Firestore")]
```

## 設計ポイント

1. **コスト最適化（FinOps）**：クラウド上に高価なGPUインスタンスを持たず、軽量コンテナとマネージドAPI（Gemini API / google-tts-api）を組み合わせてコストゼロ運用を実現。
2. **マルチテナント記憶分離**：DiscordのユーザーIDをキーに Firestore のドキュメントを分離し、複数人の会話履歴が混在しない設計。
3. **インメモリ音声変換と自動復旧**：パイプ処理（stdin/stdout）でメモリ上にて48kHzステレオPCMおよび1.6倍速へ変換しディスクI/Oを排除。`restart: unless-stopped` による自動再起動も実装。
4. **Terraform（IaC）と最小権限IAM**：`e2-micro` VMのDocker自動構築と、Firestore読み書きのみを許可するサービスアカウント（`roles/datastore.user`）をコード化。

## 開発・検証で直面した技術的課題と解決策

1. **Discord DAVE（エンドツーエンド暗号化）プロトコルへの対応**
   - **課題**: 当初 Python（discord.py）で構築していた際、Discordの必須暗号化仕様（DAVE）におけるサードパーティ受信ライブラリの非対応により、音声受信および再生タイミングの競合が発生した。
   - **解決策**: 音声ゲートウェイ層を公式エコシステム（`@discordjs/voice` + `@snazzah/davey`）が充実している Node.js へ刷新し、DAVE暗号化の完全復号・送信と1.6倍速のリアルタイム音声応答を実現した。

2. **WSL2仮想NAT環境でのUDPパケット遮断の切り分け**
   - **課題**: WSL2上のコンテナ環境において、TCP（Gateway接続）は成功するものの、ボイス通信のUDP（IP Discovery）パケットが仮想NATでタイムアウトする事象が発生した。
   - **解決策**: 既存の別プロジェクト（WSL2 NAT前提構成）のネットワーク設定を変更せず保護するため、ローカル実機検証はWindowsネイティブ環境へ分離し、本番環境は標準LinuxネットワークでUDPが直接通る Google Cloud Compute Engine（Docker）構成とした。

3. **LLM APIの課金ティア切り替えに伴う402/403エラーの解消**
   - **課題**: Google Cloud の請求先アカウント設定変更に伴い、プロジェクトがプリペイド有料枠（残高$0）へ移行し `402 RESOURCE_EXHAUSTED` エラーが発生した。
   - **解決策**: 請求先リンクを分離した新規プロジェクトで無料枠（Free Tier）のAPIキーを再発行し、コストゼロ運用を復旧させた。

## 本番環境デプロイ実績と今後の展望（ロードマップ）

- **Google Cloud 本番24時間稼働の達成**：
  - Terraform により `us-central1` の `e2-micro` インスタンスおよび最小権限サービスアカウント（`roles/datastore.user`）を自動構築し、Docker コンテナによる24時間バックグラウンド稼働と予算アラート監視を実現した。
- **実運用から見えた課題と次期構想（オンプレ×クラウドのハイブリッド最適化）**：
  - 米国リージョンとのネットワーク往復およびクラウドAPI推論による数秒のレイテンシ（応答遅延）が実測値として確認された。
  - 今後は自宅サーバー（GPU環境）上でリソース調停とフルデュプレックス（同時双方向音声処理・割り込み検知）を組み合わせた超低遅延基盤を構築し、自宅サーバー停止時は本クラウド環境へフェイルオーバーさせるハイブリッド構成の完成を目指す。

### 5. リソース保護とライフサイクル管理（ゾンビ接続の防止）
低リソース環境（GCE e2-micro 等）での24時間安定稼働を前提とし、不要な音声処理やネットワーク帯域の浪費を防ぐためのライフサイクル制御を実装しています。

* **明示的な退出制御 (`!leave`)**: 同一ボイスチャンネル内のメンバーからのみ切断コマンドを受け付けるバリデーションを設け、第三者による誤操作を防ぎつつ即座に音声コネクションを破棄します。
* **無人検知による自動退出 (`VoiceStateUpdate`)**: 通話内の人間メンバーが0人になった瞬間に音声ストリームと処理フラグ（`activeSpeakers` / `isProcessing`）をリセットして自動切断し、無人チャンネルへの居座りによるメモリ・CPU浪費を防止しています。
* **Graceful Shutdown (`SIGINT` / `SIGTERM`)**: コンテナの再起動やVM停止シグナル検知時に、全サーバーのボイスコネクションとDiscordクライアントを明示的に破棄してからプロセスを終了させ、再起動後の状態不整合やゴースト接続を防ぎます。
