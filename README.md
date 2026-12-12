# ⚡ EP & PFA Papers（不整脈・カテーテルアブレーション最新論文ナビ）

不整脈・カテーテルアブレーション・パルスフィールドアブレーション（PFA）領域の主要14誌＋和文誌から最新論文を自動収集し、日本語の臨床ポイント（3〜4行）と抄録全訳を提供するアプリ（Web / PWA / iOS / Android）です。

- **Web版**: https://hiromiyoshimu-a11y.github.io/-/
- **iOS版 (App Store)**: https://apps.apple.com/jp/app/ep-pfa-papers/id6827514368
- **解説記事 (note)**: https://note.com/dreamy_weasel596/n/n862b06f366b9

---

## 🏗️ 現行アーキテクチャ & データフロー

```text
[PubMed E-utilities API] ─┐
                          ├─▶ src/pubmedFetcher.js (研究デザイン/関連性/症例数/重複集約)
[Crossref API (先行公開)] ┘
                          │
                          ▼
                  src/summarizer.js (Gemini API による日本語ポイント・抄録全訳)
                          │
                          ├─▶ public/papers.json (Web / PWA / iOS 配信用データ)
                          ├─▶ outputs/*.xlsx (Excelレポート)
                          └─▶ src/mailer.js + src/xDraftGenerator.js (メール通知 & X投稿下書き)
```

### 対象14誌グループ
- **総合医学・循環器トップ誌**（EP関連論文のみ抽出）: NEJM / Nat Med / JAMA / JAMA Cardiology / Circulation / European Heart Journal
- **不整脈専門誌**（全原著を対象、Letter/Editorial/Comment除外）: Heart Rhythm / Heart Rhythm O2 / EP Europace / JACC: Clinical Electrophysiology / Circulation: Arrhythmia and Electrophysiology / JCE / JICE / Heart Rhythm Case Reports / Journal of Arrhythmia / 和文誌（心電図・心臓）

---

## 📁 主なディレクトリ構成

```text
├── .github/workflows/
│   ├── weekly_pubmed.yml       # 定期論文収集・要約・Excel出力・Pages公開（失敗時メール通知あり）
│   └── build_android_apk.yml   # アプリ変更時のテスト・Webビルド・Android APK (Release) & Pages公開
├── src/
│   ├── index.js                # 収集・要約・JSON/Excel出力・メール送信のメインエントリーポイント
│   ├── pubmedFetcher.js        # PubMed取得、PublicationType優先分類、EP関連性フィルタ、N抽出
│   ├── crossrefFetcher.js      # Crossref API からの先行公開（Ahead of Print）補完
│   ├── doiUtils.js             # DOI正規化、Vancouver出典生成、同一試験・テーマ集約
│   ├── summarizer.js           # Gemini API 要約・全訳（文末完結チェック付き）
│   ├── xDraftGenerator.js      # X（旧Twitter）投稿用下書き生成
│   ├── webApp.js / webApp.css  # フロントエンドUI（Vite + Capacitor）
│   └── jhrsTerms.json          # 不整脈専門用語辞書
├── tests/
│   └── classification.test.mjs # 研究デザイン・N抽出・関連性・DOI・重複集約の回帰テスト
├── public/
│   ├── papers.json             # 公開用論文データ
│   ├── ogp.png                 # OGPカード画像 (1200x630)
│   └── sw.js                   # PWA Service Worker
└── ios/                        # Capacitor iOS プロジェクト
```

---

## 🚀 開発・更新手順

### 1. セットアップとテスト
```bash
npm ci
npm test        # 回帰テスト (node --test)
npm run dev     # ローカル開発サーバー
```

### 2. Webビルド & iOS 同期
```bash
npm run build
npx cap copy ios
```

### 3. 手動での論文収集（`.env` 設定時）
`.env.example` を参考に `.env` を作成し、以下を実行します：
```bash
node src/index.js
```

### 4. GitHub Actions（自動運用）
リポジトリの `Settings > Secrets and variables > Actions` に以下を登録して運用します：
- `GEMINI_API_KEY`: Gemini API キー
- `SMTP_HOST` / `SMTP_PORT` / `SMTP_USER` / `SMTP_PASS`: 通知メール用 SMTP 設定
- `NOTIFICATION_EMAIL`: 週次レポートおよび失敗通知の送信先メールアドレス
