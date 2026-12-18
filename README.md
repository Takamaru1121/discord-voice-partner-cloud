# ☁️ Discord Voice Partner Cloud（GCP 24時間常時稼働・コストゼロ音声対話Bot）

ローカルPCの電源を切った状態でも、Discordのボイスチャンネル上で複数メンバーが24時間365日ハンズフリー音声対話を行えるクラウド常時稼働型AI基盤です。
Google Cloud の無料枠（`e2-micro`）とマネージドサービスを組み合わせ、**運用コストゼロ・完全IaC管理**で本番稼働させています。

## 💡 技術ハイライト（3行まとめ）

- **GCP Always Free枠での24時間本番稼働**：Google Cloud Compute Engine（`e2-micro` / `us-central1`）＋ Docker 上で24時間常時稼働を実現し、予算アラート監視とコンテナ自動再起動（`restart: unless-stopped`）で課金ゼロの安定運用を継続。
- **最新E2EE音声プロトコル（DAVE）対応**：Discordのエンドツーエンド暗号化（DAVEプロトコル）に対応するため音声ゲートウェイ層を Node.js 22（`@discordjs/voice`）で構築し、安定通話を実現。
- **マルチテナント記憶設計＆Terraform IaC**：DiscordのユーザーIDをキーに Firestore ドキュメントを分離して複数人の文脈を個別保持し、クラウド基盤と最小権限IAMを Terraform（HCL）でコード化。

## 🏗 システムアーキテクチャ

```mermaid
flowchart LR
    User(["Discord ボイスチャンネル"]) <-->|"DAVE E2EE 音声ストリーム"| Bot["Node.js 22 Bot (@discordjs/voice)"]
    subgraph GCP ["Google Cloud Platform (Terraform管理)"]
        subgraph GCE ["Compute Engine e2-micro (Docker)"]
            Bot --> Brain["Gemini API 連携 & 応答生成"]
            Bot --> TTS["音声合成 (google-tts-api)"]
            TTS --> Bot
        end
        Bot <-->|"ユーザーID別 非同期同期"| FS[("Cloud Firestore (Native)")]
        Billing["予算アラート監視"] -.-> GCE
    end
```

## 💻 検証環境・技術スタック

- **クラウド基盤**: Google Cloud Platform（Compute Engine `e2-micro`, Cloud Firestore, IAM, Cloud Billing Alert）
- **IaC / コンテナ**: Terraform（HCL） / Docker / Docker Compose
- **ランタイム / 音声処理**: Node.js 22 / `@discordjs/voice`（DAVE E2EE対応） / `prism-media` / `ffmpeg`
- **AI・音声API**: Google Gemini API / `google-tts-api`

## 🛠 インフラ・運用面で工夫した点（技術的課題と解決策）

### 1. Discord必須暗号化（DAVEプロトコル）への対応と技術選定
- 当初はPython製音声ライブラリで開発を進めていましたが、Discord側のE2EE（DAVEプロトコル）必須化に伴い音声受信が動作しなくなる課題に直面しました。
- サードパーティライブラリの改修待ちによる長期停止リスクを避けるため、公式仕様への追従が早い Node.js 22（`@discordjs/voice`）へ音声ゲートウェイ層を刷新し、安定した双方向通話を実現しました。

### 2. ネットワーク疎通の切り分けとGCP本番環境への展開
- WSL2の仮想NAT環境下では音声UDPパケットが遮断される問題が発生したため、既存環境を汚さずに検証を分離し、標準的なLinuxネットワークスタックを持つ Google Cloud Compute Engine（Ubuntu VM）上の Docker コンテナへ本番展開して解決しました。

### 3. リソース保護（無人自動退出・Graceful Shutdown）とコストゼロ運用
- `e2-micro`（メモリ1GB）の限られたリソースで24時間安定稼働させるため、通話チャンネルが無人になった際の自動ボイスチャンネル退出機能と、`leave` コマンドおよび `SIGTERM` シグナル受信時の安全な終了処理（Graceful Shutdown）を実装し、メモリリークやゾンビ接続を防止しています。
- 推論を Gemini API へ集約してGPUインスタンスを不要とし、GCPのAlways Free枠（`us-central1`）と課金予算アラート監視を組み合わせることで運用コストゼロを維持しています。

### 4. マルチテナント記憶管理とTerraformによるIaC化
- 複数メンバーが同時に参加するDiscord通話に対応するため、ユーザーIDごとに Firestore ドキュメントを分離して会話コンテキストを個別保持するマルチテナント設計を採用しました。
- VM・Firestore・最小権限IAMサービスアカウント（`roles/datastore.user`）はすべて `terraform/` 配下の HCL でコード化し、環境再現性とセキュリティを担保しています。

### 5. 潜在バグ対策とレイテンシ・コスト最適化（トラブルシューティング）

- **DAVE E2EE暗号化ネイティブ依存の固定と接続安定化**：`@discordjs/voice` でのエンドツーエンド暗号化ハンドシェイク停滞（`signalling` ループ）に対し、`@snazzah/davey` の依存明記と接続前のステートクリーンアップを実装し、安定した音声ストリーム確立を実現。
- **特権Intent非依存の無人自動退出とゴースト接続防止**：サーバーメンバーキャッシュ未取得時でも正常に発話認識・退出判定を行えるようフェイルセーフ取得と退出者除外カウントを導入。さらに自動退出時のリスナー全破棄（`removeAllListeners`）により、意図しない再入室ループとVC上のゴースト残留を解消。

- **マルチモーダル1パス統合による応答遅延とAPIコストの50%削減**：音声認識（STT）と対話生成（LLM）を直列で2回呼び出していたパイプラインを見直し、WAVバイナリの直接入力と構造化出力（JSON）を用いた単一APIコールへ統合。往復レイテンシを半減させるとともにAPIコール数を削減。
- **Opusストリーム例外によるプロセスダウン防止（可用性向上）**：ネットワーク瞬断等で破損パケットを受信した際、ストリームの未処理エラー（Unhandled 'error' event）でボット全体がクラッシュする潜在リスクを特定し、エラーハンドリングおよび話者ロック（`activeSpeakers`）の確実な解放処理を実装。
- **長期稼働時のメモリリーク防止と動的TTSタイムアウト制御**：インメモリ会話履歴キャッシュの配列肥大化を防ぐインプレース上限管理（直近10ターン保持）を導入。さらに音声再生タイムアウトを固定値（8秒）から発話文字数に応じた動的算出へ変更し、長文応答の途中切断を解消。

## 🐳 デプロイ・起動方法

```bash
# 1. Terraform による Google Cloud リソース構築
cd terraform && terraform init && terraform apply

# 2. 環境変数（.env）と認証キー配置後、Docker で起動
docker compose up -d --build
```

## ✅ 環境再現性・可搬性（Portability & Reproducibility）の検証実績

- **クリーンビルド（`--no-cache`）およびGCP本番再構築検証済み**：依存パッケージの厳密固定と設定構文チェックを通過した上で、Compute Engine 上でのコンテナ再ビルド・正常起動（`Ready` 到達）および無人自動退出の動作を実機検証済み。

- **Terraform によるインフラ構築の完全コード化**：VM・Firestore・最小権限IAM（`roles/datastore.user`）を HCL で定義し、環境差異（設定ドリフト）のない再構築を検証済み。
- **コンテナ標準化と依存固定**：Node.js 22 ベースイメージと `package-lock.json` / `docker-compose.yml` による環境分離・自動再起動（`restart: unless-stopped`）を実装。
- **機密情報の分離管理**：APIキー（`.env`）およびサービスアカウント鍵を `.gitignore` で除外し、テンプレート（`.env.example`）による安全な環境構築手順を整備。

---

## 🔒 セキュリティ強化・コンテナ堅牢化（Hardening）

自作の汎用エージェント・ハーネス（[asymmetric-agent-harness](https://github.com)）による自動セキュリティ監査（`agent -t review`）を実施し、本番運用を見据えたコンテナの最小権限化（非特権ユーザー実行・キャッシュ削除）を適用しました。
