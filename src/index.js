import path from 'path';
import fs from 'fs';
import dotenv from 'dotenv';
import { fetchCatheterAblationPapers, recheckRecentPapersMetadata, mergePreservedCachedPapers } from './pubmedFetcher.js';
import { summarizePapers } from './summarizer.js';
import { generateExcelReport } from './excelGenerator.js';
import { generateJsonReport } from './jsonGenerator.js';
import { sendEmailNotification } from './mailer.js';
import { buildXPostDrafts } from './xDraftGenerator.js';

dotenv.config();

async function main() {
  console.log('====================================================');
  console.log(' 🩺 PubMed カテーテルアブレーション論文要約ワークフロー ');
  console.log('====================================================');

  const daysPast = parseInt(process.env.DAYS_PAST || '365', 10);
  const maxResults = parseInt(process.env.MAX_RESULTS || '1500', 10);

  try {
    // 1. PubMedより論文データ取得
    const fetchedPapers = await fetchCatheterAblationPapers(daysPast, maxResults);
    
    if (fetchedPapers.length < 300) {
      throw new Error(`取得論文数が異常に少ないため中断します (${fetchedPapers.length}件)。既存データの消失を防止しました。`);
    }

    // 1.5 既存キャッシュから一時的な取得脱落・期間窓スライド分を保持して消失を防止（新規論説は除外）
    let rawPapers = fetchedPapers;
    let excludedEditorialCount = 0;
    if (fs.existsSync('public/papers.json')) {
      try {
        const prevData = JSON.parse(fs.readFileSync('public/papers.json', 'utf-8'));
        if (prevData && Array.isArray(prevData.papers)) {
          const { merged, preservedCount, preservedPmids, excludedEditorialCount: exEdCount = 0, excludedEditorialPmids = [] } = mergePreservedCachedPapers(fetchedPapers, prevData.papers);
          rawPapers = merged;
          excludedEditorialCount = exEdCount;
          if (preservedCount > 0) {
            console.log(`[Main] 既存キャッシュから取得脱落分 ${preservedCount}件を保持しました: ${preservedPmids.slice(0, 10).join(', ')}`);
          }
          console.log(`[Main] 論説・コメント新規除外件数: ${excludedEditorialCount}件${excludedEditorialPmids.length > 0 ? ` (${excludedEditorialPmids.slice(0, 10).join(', ')})` : ''}`);
        }
      } catch (e) {
        console.warn('[Main] キャッシュ保持チェックをスキップ:', e.message);
      }
    }

    // 2. 抄録の日本語要約処理
    const summarizedPapers = await summarizePapers(rawPapers);

    // 2.5 直近90日分の Publication Type / CommentsCorrections を再確認し非論文を除外
    const verifiedPapers = await recheckRecentPapersMetadata(summarizedPapers, 90);

    // 3. Webアプリ用 JSON データファイル出力
    generateJsonReport(verifiedPapers, 'public/papers.json', { excludedEditorialCount });
    generateJsonReport(verifiedPapers, 'outputs/papers.json', { excludedEditorialCount });

    // 3. Excelファイル出力
    const todayStr = new Date().toISOString().split('T')[0];
    const outputDir = path.resolve('outputs');
    let datedFileName = `Catheter_Ablation_Papers_${todayStr}.xlsx`;
    let datedFilePath = path.join(outputDir, datedFileName);
    const latestFilePath = path.join(outputDir, 'latest_catheter_ablation_papers.xlsx');

    // ファイルが開かれてロックされている場合への安全対応
    try {
      await generateExcelReport(summarizedPapers, datedFilePath);
    } catch (err) {
      if (err.code === 'EBUSY') {
        const timestamp = Date.now();
        datedFileName = `Catheter_Ablation_Papers_${todayStr}_${timestamp}.xlsx`;
        datedFilePath = path.join(outputDir, datedFileName);
        console.warn(`[Main] 元のファイルが開かれているため、別名で保存します: ${datedFilePath}`);
        await generateExcelReport(summarizedPapers, datedFilePath);
      } else {
        throw err;
      }
    }

    // 最新版としてコピーを作成（ロックされている場合はスキップ/別名）
    try {
      fs.copyFileSync(datedFilePath, latestFilePath);
      console.log(`[Main] 最新版ファイルを作成しました: ${latestFilePath}`);
    } catch {
      console.warn(`[Main] latest_catheter_ablation_papers.xlsx が開かれているためコピーをスキップしました。`);
    }

    // 4. X投稿用下書き生成 & メール通知 (環境変数設定時のみ)
    const { text: xDraftsText } = buildXPostDrafts(summarizedPapers);
    await sendEmailNotification(datedFilePath, summarizedPapers.length, xDraftsText);

    console.log('\n✅ 処理が完了しました！');
    console.log(`📄 生成ファイル: ${datedFilePath}`);
  } catch (err) {
    console.error('❌ エラーが発生しました:', err);
    process.exit(1);
  }
}

main();
