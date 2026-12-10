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

## 今後のアーキテクチャ展望（技術的トレードオフ）
- **Discord DAVE（エンドツーエンド暗号化）プロトコルへの対応**：現行のPython版では、Discordの必須暗号化仕様（DAVE）におけるサードパーティ音声受信ライブラリの制約を考慮し、安定稼働を最優先して「テキスト／ボイスメッセージ入力 ＋ インメモリ生成MP3音声プレイヤー応答」のハイブリッドUIを採用しています。
- **次期マイクロサービス化計画**：完全ハンズフリーのリアルタイム通話受信を実現するため、次期バージョンでは音声送受信ゲートウェイ層のみを `@discordjs/voice` + `@snazzah/davey`（Node.js）へ分離し、LLM推論・Firestore記憶基盤と連携させる構成を計画しています。


## 開発環境（WSL）での技術的課題と解決策

### 1. ファイル配置によるビルド・ホットリロードの遅延
* **課題**: Windows側（`/mnt/c/`）のディレクトリにプロジェクトを配置していたため、開発サーバーの起動やホットリロードに非常に時間がかかっていた。
* **原因**: WSL2とWindows間のファイルシステムを跨ぐI/O処理に大きなオーバーヘッドが発生していたため。
* **解決策**: プロジェクトをWSL（Ubuntu）側のホームディレクトリ配下（`~/projects/`）へ移動し、VS Codeの「Remote - WSL」拡張機能経由で開発を行う構成に変更したことで、処理速度を大幅に改善した。

### 2. 改行コード（CRLF / LF）の混在によるスクリプト実行エラー
* **課題**: シェルスクリプトの実行時に構文エラーが発生し、Git上でも意図しないファイル全体の差分が検知された。
* **原因**: Windows側の環境設定の影響で、ファイルの改行コードが `CRLF` に自動変換されていたため。
* **解決策**: プロジェクトルートに `.gitattributes` と `.editorconfig` を配置し、リポジトリ全体で改行コードを `LF` に統一・強制する設定を導入して再発を防止した。

### 3. ローカルサーバーへの接続（localhost）の問題
* **課題**: WSL上で起動したアプリケーション（またはDB）に対し、Windows側のブラウザやクライアントツールからアクセスできない事象が発生した。
* **原因**: WSL2の仮想ネットワーク仕様により、Windowsホスト側と異なるIPアドレスが割り当てられ、ローカルループバック（`127.0.0.1`）のみのリッスンでは外部（Windows側）からの通信を受け付けないため。
* **解決策**: サーバーのバインドアドレスを `0.0.0.0` に設定し、すべてのネットワークインターフェースからの接続を許可することで、Windows側から安定してアクセスできるよう改善した。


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
